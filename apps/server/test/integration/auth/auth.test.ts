import { readFileSync } from 'node:fs';
import { eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { getAdminPasswordHash, setAdminPassword } from '../../../src/auth/admin-credential';
import { createLoginRateLimiter } from '../../../src/auth/login-rate-limiter';
import { createSession, hashToken } from '../../../src/auth/session';
import { sessions, settings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { authenticatedHeaders, TEST_ORIGIN } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

/** テストごとに生成するパスワード（固定の初期認証情報を仕様にしない） */
function randomPassword() {
	return `pw-${crypto.randomUUID()}`;
}

describe('認証', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let log: ReturnType<typeof createMemoryStream>;
	let app: ReturnType<typeof createApp>;
	let password: string;

	beforeEach(async () => {
		t = createTempDatabase();
		log = createMemoryStream();
		app = createApp({
			db: t.db,
			logger: createLogger({ destination: log.stream }),
			loginRateLimiter: createLoginRateLimiter({ maxFailures: 3, windowMs: 60_000 }),
		});
		password = randomPassword();
		await setAdminPassword(t.db, password);
	});

	afterEach(() => {
		t.dispose();
	});

	function login(body: unknown, headers: Record<string, string> = { Origin: TEST_ORIGIN }) {
		return app.request('/api/v1/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: JSON.stringify(body),
		});
	}

	function sessionCookie(res: Response): string {
		const header = res.headers.get('Set-Cookie') ?? '';
		const match = /__Host-ytlr_session=([^;]*)/.exec(header);
		return match?.[1] ?? '';
	}

	describe('管理者パスワード', () => {
		it('Argon2id のハッシュだけを保存し、平文は保存しない', () => {
			const stored = getAdminPasswordHash(t.db);
			expect(stored).toMatch(/^\$argon2id\$/);
			const dump = JSON.stringify(t.db.select().from(settings).all());
			expect(dump).not.toContain(password);
		});

		it('短すぎるパスワードは登録できない', async () => {
			expect(await setAdminPassword(t.db, 'short')).toEqual({ ok: false, error: 'too_short' });
		});

		it('パスワードを変更すると既存のセッションを失効させる', async () => {
			createSession(t.db);
			await setAdminPassword(t.db, randomPassword());
			expect(t.db.select().from(sessions).where(isNull(sessions.revokedAt)).all()).toHaveLength(0);
		});

		it('未登録の場合はログインできず、セットアップを促す', async () => {
			t.db.delete(settings).run();
			const res = await login({ password });
			expect(res.status).toBe(503);
			expect(await res.json()).toMatchObject({ error: { code: 'ADMIN_NOT_CONFIGURED' } });
		});
	});

	describe('ログイン', () => {
		it('成功すると HttpOnly・Secure・SameSite の Cookie を発行し、トークンのハッシュだけを保存する', async () => {
			const res = await login({ password });
			expect(res.status).toBe(200);
			const header = res.headers.get('Set-Cookie') ?? '';
			expect(header).toMatch(/^__Host-ytlr_session=/);
			expect(header).toContain('HttpOnly');
			expect(header).toContain('Secure');
			expect(header).toContain('SameSite=Strict');
			expect(header).toContain('Path=/');

			const token = sessionCookie(res);
			const rows = t.db.select().from(sessions).all();
			expect(rows).toHaveLength(1);
			expect(rows[0]?.tokenHash).toBe(hashToken(token));
			expect(JSON.stringify(rows)).not.toContain(token);
		});

		it('パスワードが違えば 401', async () => {
			const res = await login({ password: 'wrong-password-123' });
			expect(res.status).toBe(401);
			expect(res.headers.get('Set-Cookie')).toBeNull();
		});

		it('失敗が上限に達したら 429 を返し、正しいパスワードでも受け付けない', async () => {
			for (let i = 0; i < 3; i++) {
				expect((await login({ password: 'wrong-password-123' })).status).toBe(401);
			}
			const res = await login({ password });
			expect(res.status).toBe(429);
			expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
		});

		it('並列に送られたログインも試行回数の上限を超えて照合しない', async () => {
			const responses = await Promise.all(
				Array.from({ length: 20 }, () => login({ password: 'wrong-password-123' })),
			);
			const statuses = responses.map((res) => res.status);
			expect(statuses.filter((status) => status === 401)).toHaveLength(3);
			expect(statuses.filter((status) => status === 429)).toHaveLength(17);
		});

		it('保存されたハッシュが壊れていれば 503 を返し、失敗回数に数えない', async () => {
			t.db.update(settings).set({ value: 'broken-hash' }).run();
			for (let i = 0; i < 4; i++) {
				expect((await login({ password })).status).toBe(503);
			}
			expect(JSON.stringify(log.lines())).toContain('ADMIN_HASH_INVALID');
		});

		it('別オリジンからのログインは 403 で、security ログに残す', async () => {
			const res = await login({ password }, { Origin: 'https://evil.example' });
			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({ error: { code: 'ORIGIN_NOT_ALLOWED' } });
			expect(JSON.stringify(log.lines())).toContain('ORIGIN_NOT_ALLOWED');
			expect(JSON.stringify(log.lines())).toContain('evil.example');
		});

		it('公開オリジンを設定した場合は、完全に一致する Origin だけを受け付ける', async () => {
			const strict = createApp({
				db: t.db,
				logger: createLogger({ destination: log.stream }),
				allowedOrigins: ['https://mac.example.ts.net'],
			});
			const send = (origin: string, host: string) =>
				strict.request('/api/v1/auth/login', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', Origin: origin, Host: host },
					body: JSON.stringify({ password }),
				});
			// DNS リバインディング（Origin と Host が攻撃者のドメインで一致）を拒否する
			expect((await send('http://evil.example', 'evil.example')).status).toBe(403);
			// スキームが違うものも拒否する
			expect((await send('http://mac.example.ts.net', 'mac.example.ts.net')).status).toBe(403);
			expect((await send('https://mac.example.ts.net', 'mac.example.ts.net')).status).toBe(200);
		});

		it('ログイン時に期限切れ・失効済みのセッションを片付ける', async () => {
			createSession(t.db, new Date(Date.now() - 60 * 24 * 60 * 60 * 1_000));
			const revoked = createSession(t.db);
			t.db
				.update(sessions)
				.set({ revokedAt: new Date() })
				.where(eq(sessions.tokenHash, hashToken(revoked.token)))
				.run();
			expect((await login({ password })).status).toBe(200);
			expect(t.db.select().from(sessions).all()).toHaveLength(1);
		});

		it('パスワード・トークン・Cookie をログに出力しない', async () => {
			const res = await login({ password });
			const token = sessionCookie(res);
			await login({ password: `${password}-wrong` });
			await app.request('/api/v1/auth/session', {
				headers: { Cookie: `__Host-ytlr_session=${token}` },
			});
			const output = JSON.stringify(log.lines());
			expect(output).not.toContain(password);
			expect(output).not.toContain(token);
		});
	});

	describe('セッション', () => {
		it('ログイン後はセッション確認が成功し、ログアウトで失効する', async () => {
			const token = sessionCookie(await login({ password }));
			const cookie = { Cookie: `__Host-ytlr_session=${token}` };
			expect((await app.request('/api/v1/auth/session', { headers: cookie })).status).toBe(200);

			const out = await app.request('/api/v1/auth/logout', {
				method: 'POST',
				headers: { ...cookie, Origin: TEST_ORIGIN },
			});
			expect(out.status).toBe(204);
			expect(out.headers.get('Set-Cookie')).toContain('Max-Age=0');
			expect(
				t.db
					.select()
					.from(sessions)
					.where(eq(sessions.tokenHash, hashToken(token)))
					.get()?.revokedAt,
			).toBeInstanceOf(Date);
			expect((await app.request('/api/v1/auth/session', { headers: cookie })).status).toBe(401);
		});

		it('期限切れのセッションは使えない', async () => {
			const { token } = createSession(t.db, new Date(Date.now() - 2_000), 1_000);
			const res = await app.request('/api/v1/auth/session', {
				headers: { Cookie: `__Host-ytlr_session=${token}` },
			});
			expect(res.status).toBe(401);
		});
	});

	describe('録画 API の保護', () => {
		const body = JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' });

		it('未認証なら 401', async () => {
			const res = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN },
				body,
			});
			expect(res.status).toBe(401);
			expect(await res.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
		});

		it('不正なトークンでは 401', async () => {
			const res = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Origin: TEST_ORIGIN,
					Cookie: '__Host-ytlr_session=forged',
				},
				body,
			});
			expect(res.status).toBe(401);
		});

		it('認証済みでも Origin が無く Sec-Fetch-Site も無ければ 403', async () => {
			const { Cookie } = authenticatedHeaders(t.db);
			const res = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Cookie: Cookie ?? '' },
				body,
			});
			expect(res.status).toBe(403);
		});

		it('認証済みで同一オリジンなら受け付ける', async () => {
			const res = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
				body,
			});
			expect(res.status).toBe(202);
		});
	});

	it('CLI のソースはパスワードを引数で受け取らない', () => {
		const source = readFileSync(
			new URL('../../../src/cli/set-admin-password.ts', import.meta.url),
			'utf8',
		);
		expect(source).not.toMatch(/argv\[\d\]/);
	});

	describe('認証の範囲', () => {
		it('認証 API 以外は、未定義のパスを含めてセッションが無ければ 401', async () => {
			for (const [method, url] of [
				['GET', '/api/v1/recordings'],
				['POST', '/api/v1/recordings'],
				['GET', '/api/v1/schedules'],
				['GET', '/api/v1/events'],
			] as const) {
				const res = await app.request(url, { method, headers: { Origin: TEST_ORIGIN } });
				expect(res.status, `${method} ${url}`).toBe(401);
			}
		});
	});
});

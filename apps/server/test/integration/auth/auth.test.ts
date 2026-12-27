import { readFileSync } from 'node:fs';
import { eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { getAdminPasswordHash, setAdminPassword } from '../../../src/auth/admin-credential';
import { createApiToken, findValidApiToken } from '../../../src/auth/api-token';
import { createLoginRateLimiter } from '../../../src/auth/login-rate-limiter';
import { createSession, hashToken } from '../../../src/auth/session';
import { sessions, settings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { readSettings, updateSettings } from '../../../src/services/settings-service';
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
		const match = /__Host-livekeeper_session=([^;]*)/.exec(header);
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

	describe('パスワードの変更（POST /auth/password）', () => {
		function changePassword(body: unknown, headers: Record<string, string>) {
			return app.request('/api/v1/auth/password', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...headers },
				body: JSON.stringify(body),
			});
		}

		it('現在のパスワードが正しければ変更し、この端末以外のセッションだけを失効させ、API トークンは残す', async () => {
			const other = createSession(t.db);
			const { token: apiToken } = createApiToken(t.db, {
				name: 'iPhone',
				scopes: ['recordings:create'],
				expiresInDays: 30,
			});
			const headers = authenticatedHeaders(t.db);
			const newPassword = randomPassword();
			const res = await changePassword({ currentPassword: password, newPassword }, headers);
			expect(res.status).toBe(204);

			// 変更した端末はログインしたまま、ほかの端末はログアウトされる
			expect((await app.request('/api/v1/auth/session', { headers })).status).toBe(200);
			const otherRes = await app.request('/api/v1/auth/session', {
				headers: { Cookie: `__Host-livekeeper_session=${other.token}` },
			});
			expect(otherRes.status).toBe(401);
			expect(findValidApiToken(t.db, apiToken)).not.toBeNull();

			// 新しいパスワードでだけログインできる
			expect((await login({ password })).status).toBe(401);
			expect((await login({ password: newPassword })).status).toBe(200);
		});

		it('現在のパスワードが違えば 400 で変更せず、セッションも失効させない', async () => {
			const headers = authenticatedHeaders(t.db);
			const res = await changePassword(
				{ currentPassword: 'wrong-password-123', newPassword: randomPassword() },
				headers,
			);
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ error: { code: 'INVALID_CURRENT_PASSWORD' } });
			expect((await app.request('/api/v1/auth/session', { headers })).status).toBe(200);
			expect((await login({ password })).status).toBe(200);
		});

		it('現在のパスワードの誤りはログインと同じ試行回数制限で数える', async () => {
			const headers = authenticatedHeaders(t.db);
			for (let i = 0; i < 3; i++) {
				await changePassword(
					{ currentPassword: `wrong-${i}-password`, newPassword: randomPassword() },
					headers,
				);
			}
			const res = await changePassword(
				{ currentPassword: password, newPassword: randomPassword() },
				headers,
			);
			expect(res.status).toBe(429);
			expect((await login({ password })).status).toBe(429);
		});

		it('新しいパスワードが短すぎれば 400 で変更しない', async () => {
			const headers = authenticatedHeaders(t.db);
			const res = await changePassword(
				{ currentPassword: password, newPassword: 'short' },
				headers,
			);
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ error: { code: 'PASSWORD_POLICY' } });
			expect((await login({ password })).status).toBe(200);
		});

		it('ログインしていなければ 401、API トークンでは 403 で変更できない', async () => {
			const body = { currentPassword: password, newPassword: randomPassword() };
			expect((await changePassword(body, { Origin: TEST_ORIGIN })).status).toBe(401);
			const { token } = createApiToken(t.db, {
				name: 'iPhone',
				scopes: ['recordings:create', 'recordings:read', 'schedules:create', 'schedules:read'],
				expiresInDays: 30,
			});
			const res = await changePassword(body, {
				Origin: TEST_ORIGIN,
				Authorization: `Bearer ${token}`,
			});
			expect(res.status).toBe(403);
			expect((await login({ password })).status).toBe(200);
		});

		it('平文のパスワードをログに残さない', async () => {
			const newPassword = randomPassword();
			await changePassword({ currentPassword: password, newPassword }, authenticatedHeaders(t.db));
			expect(JSON.stringify(log.lines())).not.toContain(password);
			expect(JSON.stringify(log.lines())).not.toContain(newPassword);
		});
	});

	describe('復旧コード（/auth/recovery-code、/auth/reset-password）', () => {
		function post(url: string, body: unknown, headers: Record<string, string>) {
			return app.request(url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...headers },
				body: JSON.stringify(body),
			});
		}

		async function issue(headers = authenticatedHeaders(t.db)) {
			const res = await post('/api/v1/auth/recovery-code', { currentPassword: password }, headers);
			expect(res.status).toBe(201);
			expect(res.headers.get('Cache-Control')).toBe('no-store');
			return ((await res.json()) as { code: string }).code;
		}

		function reset(recoveryCode: string, newPassword: string) {
			return post(
				'/api/v1/auth/reset-password',
				{ recoveryCode, newPassword },
				{ Origin: TEST_ORIGIN },
			);
		}

		it('発行した復旧コードでログインせずに再設定でき、すべてのセッションを失効させ、コードは使えなくなる', async () => {
			const headers = authenticatedHeaders(t.db);
			expect(await (await app.request('/api/v1/auth/recovery-code', { headers })).json()).toEqual({
				issuedAt: null,
			});
			const code = await issue(headers);
			expect(code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}$/);
			const status = (await (
				await app.request('/api/v1/auth/recovery-code', { headers })
			).json()) as { issuedAt: string | null };
			expect(status.issuedAt).not.toBeNull();
			const { token: apiToken } = createApiToken(t.db, {
				name: 'iPhone',
				scopes: ['recordings:create'],
				expiresInDays: 30,
			});

			// 小文字・ハイフンなしでも受け付ける
			const newPassword = randomPassword();
			const res = await reset(code.replaceAll('-', '').toLowerCase(), newPassword);
			expect(res.status).toBe(204);
			expect((await app.request('/api/v1/auth/session', { headers })).status).toBe(401);
			expect(findValidApiToken(t.db, apiToken)).not.toBeNull();
			expect((await login({ password: newPassword })).status).toBe(200);

			// 同じコードは二度と使えない
			const again = await reset(code, randomPassword());
			expect(again.status).toBe(400);
			expect(await again.json()).toMatchObject({ error: { code: 'INVALID_RECOVERY_CODE' } });
		});

		it('発行し直すと前のコードは使えない', async () => {
			const first = await issue();
			const second = await issue();
			expect((await reset(first, randomPassword())).status).toBe(400);
			expect((await reset(second, randomPassword())).status).toBe(204);
		});

		it('未発行のコードでは再設定できない', async () => {
			const res = await reset('AAAA-AAAA-AAAA-AAAA-AAAA-AAAA', randomPassword());
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ error: { code: 'INVALID_RECOVERY_CODE' } });
		});

		it('誤ったコードはログインと同じ試行回数制限で数える', async () => {
			const code = await issue();
			for (let i = 0; i < 3; i++) {
				expect((await reset('BBBB-BBBB-BBBB-BBBB-BBBB-BBBB', randomPassword())).status).toBe(400);
			}
			expect((await reset(code, randomPassword())).status).toBe(429);
			expect((await login({ password })).status).toBe(429);
		});

		it('新しいパスワードが短すぎればコードを消費しない', async () => {
			const code = await issue();
			const res = await reset(code, 'short');
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({ error: { code: 'PASSWORD_POLICY' } });
			expect((await reset(code, randomPassword())).status).toBe(204);
		});

		it('発行には現在のパスワードが要り、API トークンや未ログインでは発行できない', async () => {
			const wrong = await post(
				'/api/v1/auth/recovery-code',
				{ currentPassword: 'wrong-password-123' },
				authenticatedHeaders(t.db),
			);
			expect(wrong.status).toBe(400);
			expect(await wrong.json()).toMatchObject({ error: { code: 'INVALID_CURRENT_PASSWORD' } });
			expect(
				(
					await post(
						'/api/v1/auth/recovery-code',
						{ currentPassword: password },
						{ Origin: TEST_ORIGIN },
					)
				).status,
			).toBe(401);
			const { token } = createApiToken(t.db, {
				name: 'iPhone',
				scopes: ['recordings:create', 'recordings:read', 'schedules:create', 'schedules:read'],
				expiresInDays: 30,
			});
			const res = await post(
				'/api/v1/auth/recovery-code',
				{ currentPassword: password },
				{ Origin: TEST_ORIGIN, Authorization: `Bearer ${token}` },
			);
			expect(res.status).toBe(403);
		});

		it('別オリジンからの再設定は受け付けない', async () => {
			const code = await issue();
			const res = await post(
				'/api/v1/auth/reset-password',
				{ recoveryCode: code, newPassword: randomPassword() },
				{ Origin: 'https://evil.example' },
			);
			expect(res.status).toBe(403);
		});

		it('Mac 上のコマンドで再設定すると復旧コードも使えなくなる', async () => {
			const code = await issue();
			await setAdminPassword(t.db, randomPassword());
			expect((await reset(code, randomPassword())).status).toBe(400);
		});

		it('平文の復旧コードと新しいパスワードをログにも DB にも残さない', async () => {
			const code = await issue();
			const newPassword = randomPassword();
			const dumpBefore = JSON.stringify(t.db.select().from(settings).all());
			expect(dumpBefore).not.toContain(code);
			expect(dumpBefore).not.toContain(code.replaceAll('-', ''));
			await reset(code, newPassword);
			const logs = JSON.stringify(log.lines());
			expect(logs).not.toContain(code);
			expect(logs).not.toContain(code.replaceAll('-', ''));
			expect(logs).not.toContain(newPassword);
		});
	});

	describe('ログイン', () => {
		it('成功すると HttpOnly・Secure・SameSite の Cookie を発行し、トークンのハッシュだけを保存する', async () => {
			const res = await login({ password });
			expect(res.status).toBe(200);
			const header = res.headers.get('Set-Cookie') ?? '';
			expect(header).toMatch(/^__Host-livekeeper_session=/);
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
				headers: { Cookie: `__Host-livekeeper_session=${token}` },
			});
			const output = JSON.stringify(log.lines());
			expect(output).not.toContain(password);
			expect(output).not.toContain(token);
		});
	});

	describe('セッション', () => {
		it('ログイン後はセッション確認が成功し、ログアウトで失効する', async () => {
			const token = sessionCookie(await login({ password }));
			const cookie = { Cookie: `__Host-livekeeper_session=${token}` };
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
				headers: { Cookie: `__Host-livekeeper_session=${token}` },
			});
			expect(res.status).toBe(401);
		});

		describe('設定「ログインの有効期間」（session_expiration）', () => {
			const DAY_MS = 24 * 60 * 60 * 1_000;

			function setSessionExpiration(days: number) {
				const result = updateSettings(
					{ db: t.db },
					{ session_expiration: days },
					readSettings({ db: t.db }),
				);
				expect(result.ok).toBe(true);
			}

			function checkSession(token: string) {
				return app.request('/api/v1/auth/session', {
					headers: { Cookie: `__Host-livekeeper_session=${token}` },
				});
			}

			it('ログイン時に設定の有効期間を読み、セッションと Cookie の期限に使う', async () => {
				setSessionExpiration(3);
				const before = Date.now();
				const res = await login({ password });
				expect(res.status).toBe(200);
				const body = (await res.json()) as { expiresAt: string };
				const expiresAt = new Date(body.expiresAt).getTime();
				expect(expiresAt).toBeGreaterThanOrEqual(before + 3 * DAY_MS);
				expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3 * DAY_MS);

				const row = t.db.select().from(sessions).get();
				expect(row?.expiresAt.getTime()).toBe(expiresAt);
				// Cookie の Expires も同じ期限にする（秒単位に丸められる）
				const cookieExpires = /Expires=([^;]+)/.exec(res.headers.get('Set-Cookie') ?? '')?.[1];
				expect(Math.abs(new Date(cookieExpires ?? '').getTime() - expiresAt)).toBeLessThan(1_000);
			});

			it('既定では 30 日', async () => {
				const before = Date.now();
				const body = (await (await login({ password })).json()) as { expiresAt: string };
				expect(new Date(body.expiresAt).getTime()).toBeGreaterThanOrEqual(before + 30 * DAY_MS);
			});

			it('有効期間を短くすると、作成日時＋新しい有効期間を過ぎた既存のセッションは失効する', async () => {
				const old = createSession(t.db, new Date(Date.now() - 2 * DAY_MS));
				const recent = createSession(t.db, new Date(Date.now() - 12 * 60 * 60 * 1_000));
				expect((await checkSession(old.token)).status).toBe(200);

				setSessionExpiration(1);
				expect((await checkSession(old.token)).status).toBe(401);
				// 認証が必要な API でも使えない
				const res = await app.request('/api/v1/auth/tokens', {
					headers: { Cookie: `__Host-livekeeper_session=${old.token}` },
				});
				expect(res.status).toBe(401);

				// 期間内のセッションは使えるが、期限は作成日時＋新しい有効期間に縮む
				const stillValid = await checkSession(recent.token);
				expect(stillValid.status).toBe(200);
				const row = t.db
					.select()
					.from(sessions)
					.where(eq(sessions.tokenHash, hashToken(recent.token)))
					.get();
				const body = (await stillValid.json()) as { expiresAt: string };
				expect(new Date(body.expiresAt).getTime()).toBe((row?.createdAt.getTime() ?? 0) + DAY_MS);
			});

			it('有効期間を短くした後のログインで、期間を過ぎたセッションを片付ける', async () => {
				createSession(t.db, new Date(Date.now() - 2 * DAY_MS));
				setSessionExpiration(1);
				expect((await login({ password })).status).toBe(200);
				expect(t.db.select().from(sessions).all()).toHaveLength(1);
			});

			it('短くして失効したセッションは、有効期間を長く戻しても復活しない', async () => {
				const old = createSession(t.db, new Date(Date.now() - 2 * DAY_MS));
				setSessionExpiration(1);
				expect((await checkSession(old.token)).status).toBe(401);
				setSessionExpiration(30);
				expect((await checkSession(old.token)).status).toBe(401);
				// 切り詰めた期限を DB に保存している
				const row = t.db
					.select()
					.from(sessions)
					.where(eq(sessions.tokenHash, hashToken(old.token)))
					.get();
				expect(row?.expiresAt.getTime()).toBe((row?.createdAt.getTime() ?? 0) + DAY_MS);
			});

			it('有効期間を長くしても、既存のセッションの期限は延ばさない', async () => {
				setSessionExpiration(1);
				const { token, expiresAt } = createSession(t.db);
				setSessionExpiration(30);
				const res = await checkSession(token);
				expect(res.status).toBe(200);
				const body = (await res.json()) as { expiresAt: string };
				expect(body.expiresAt).toBe(expiresAt.toISOString());
			});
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
					Cookie: '__Host-livekeeper_session=forged',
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

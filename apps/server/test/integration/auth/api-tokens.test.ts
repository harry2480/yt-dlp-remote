import type { ApiTokenResponse, CreateApiTokenResponse } from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { setAdminPassword } from '../../../src/auth/admin-credential';
import { findValidApiToken } from '../../../src/auth/api-token';
import { hashToken } from '../../../src/auth/session';
import { apiTokens } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { authenticatedHeaders, TEST_ORIGIN } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

const URL_INPUT = 'https://youtu.be/dQw4w9WgXcQ';

function jstInMinutes(minutes: number) {
	const date = new Date(Date.now() + minutes * 60_000);
	return new Date(date.getTime() + 9 * 60 * 60_000).toISOString().replace('Z', '+09:00');
}

describe('API トークン', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let log: ReturnType<typeof createMemoryStream>;
	let app: ReturnType<typeof createApp>;

	beforeEach(() => {
		t = createTempDatabase();
		log = createMemoryStream();
		app = createApp({ db: t.db, logger: createLogger({ destination: log.stream }) });
	});

	afterEach(() => {
		t.dispose();
	});

	async function issue(body: unknown, headers = authenticatedHeaders(t.db)) {
		return app.request('/api/v1/auth/tokens', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: JSON.stringify(body),
		});
	}

	async function issueToken(scopes: string[], expiresInDays?: number) {
		const res = await issue({ name: 'iPhone ショートカット', scopes, expiresInDays });
		expect(res.status).toBe(201);
		return (await res.json()) as CreateApiTokenResponse;
	}

	function bearer(token: string, method = 'GET', body?: unknown) {
		return {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		};
	}

	describe('発行・一覧・失効', () => {
		it('平文は発行時にだけ返し、DB にはハッシュだけを保存する', async () => {
			const created = await issueToken(['recordings:create']);
			expect(created.token).toMatch(/^livekeeper_[A-Za-z0-9_-]{43}$/);
			expect(created.scopes).toEqual(['recordings:create']);
			const row = t.db.select().from(apiTokens).where(eq(apiTokens.id, created.id)).get();
			expect(row?.tokenHash).toBe(hashToken(created.token));
			expect(JSON.stringify(t.db.select().from(apiTokens).all())).not.toContain(created.token);

			const list = await app.request('/api/v1/auth/tokens', {
				headers: authenticatedHeaders(t.db),
			});
			const body = (await list.json()) as { items: ApiTokenResponse[] };
			expect(body.items).toHaveLength(1);
			expect(JSON.stringify(body)).not.toContain(created.token);
			expect(body.items[0]).not.toHaveProperty('token');
			expect(JSON.stringify(log.lines())).not.toContain(created.token);
		});

		it('有効期限を付ける（既定 365 日、指定も可）', async () => {
			const byDefault = await issueToken(['recordings:create']);
			const days = (iso: string, from: string) =>
				Math.round((Date.parse(iso) - Date.parse(from)) / 86_400_000);
			expect(days(byDefault.expiresAt, byDefault.createdAt)).toBe(365);
			const short = await issueToken(['recordings:create'], 30);
			expect(days(short.expiresAt, short.createdAt)).toBe(30);
		});

		it('入力が不正なら 400（名前なし・知らないスコープ・重複・期限の範囲外）', async () => {
			for (const body of [
				{ name: '', scopes: ['recordings:create'] },
				{ name: 'x', scopes: [] },
				{ name: 'x', scopes: ['settings:write'] },
				{ name: 'x', scopes: ['recordings:create', 'recordings:create'] },
				{ name: 'x', scopes: ['recordings:create'], expiresInDays: 0 },
				{ name: 'x', scopes: ['recordings:create'], expiresInDays: 3651 },
			]) {
				expect((await issue(body)).status).toBe(400);
			}
		});

		it('個別に失効でき、失効後は使えない。知らない ID は 404', async () => {
			const kept = await issueToken(['recordings:read']);
			const revoked = await issueToken(['recordings:read']);
			const res = await app.request(`/api/v1/auth/tokens/${revoked.id}`, {
				method: 'DELETE',
				headers: authenticatedHeaders(t.db),
			});
			expect(res.status).toBe(200);
			expect(((await res.json()) as ApiTokenResponse).revokedAt).not.toBeNull();
			expect((await app.request('/api/v1/recordings', bearer(revoked.token))).status).toBe(401);
			expect((await app.request('/api/v1/recordings', bearer(kept.token))).status).toBe(200);

			const missing = await app.request('/api/v1/auth/tokens/unknown', {
				method: 'DELETE',
				headers: authenticatedHeaders(t.db),
			});
			expect(missing.status).toBe(404);
		});

		it('管理者パスワードを変えると、すべてのトークンを失効させる', async () => {
			const created = await issueToken(['recordings:read']);
			expect((await app.request('/api/v1/recordings', bearer(created.token))).status).toBe(200);
			await setAdminPassword(t.db, `pw-${crypto.randomUUID()}`);
			expect((await app.request('/api/v1/recordings', bearer(created.token))).status).toBe(401);
		});

		it('不正なトークンの警告は間引き、ログを溢れさせない', async () => {
			for (let i = 0; i < 5; i += 1) {
				await app.request('/api/v1/recordings', bearer(`livekeeper_${'B'.repeat(43)}`));
			}
			const warnings = log.lines().filter((line) => line.errorCode === 'API_TOKEN_INVALID');
			expect(warnings).toHaveLength(1);
		});

		it('期限切れのトークンは使えない', async () => {
			const created = await issueToken(['recordings:read'], 1);
			t.db
				.update(apiTokens)
				.set({ expiresAt: new Date(Date.now() - 1_000) })
				.where(eq(apiTokens.id, created.id))
				.run();
			expect((await app.request('/api/v1/recordings', bearer(created.token))).status).toBe(401);
		});

		it('使ったら最終利用日時を記録する（短い間隔では書き込みを間引く）', async () => {
			const created = await issueToken(['recordings:read']);
			expect(created.lastUsedAt).toBeNull();
			const first = new Date('2027-01-01T00:00:00Z');
			// 有効期限より前の時刻で照合する
			t.db
				.update(apiTokens)
				.set({ expiresAt: new Date('2028-01-01T00:00:00Z') })
				.where(eq(apiTokens.id, created.id))
				.run();
			findValidApiToken(t.db, created.token, first);
			findValidApiToken(t.db, created.token, new Date(first.getTime() + 10_000));
			const row = () => t.db.select().from(apiTokens).where(eq(apiTokens.id, created.id)).get();
			expect(row()?.lastUsedAt).toEqual(first);
			const later = new Date(first.getTime() + 120_000);
			findValidApiToken(t.db, created.token, later);
			expect(row()?.lastUsedAt).toEqual(later);
		});

		it('トークンの管理はセッションでだけ行える（API トークンでは発行・一覧・失効できない）', async () => {
			const created = await issueToken([
				'recordings:create',
				'recordings:read',
				'schedules:create',
				'schedules:read',
			]);
			const body = { name: 'x', scopes: ['recordings:create'] };
			expect((await app.request('/api/v1/auth/tokens', bearer(created.token))).status).toBe(403);
			expect(
				(await app.request('/api/v1/auth/tokens', bearer(created.token, 'POST', body))).status,
			).toBe(403);
			expect(
				(await app.request(`/api/v1/auth/tokens/${created.id}`, bearer(created.token, 'DELETE')))
					.status,
			).toBe(403);
			// 未ログインなら 401
			expect((await issue(body, { Origin: TEST_ORIGIN, Cookie: '' })).status).toBe(401);
		});
	});

	describe('認可', () => {
		it('スコープで許した API だけを使える', async () => {
			const create = await issueToken(['recordings:create']);
			const read = await issueToken(['recordings:read', 'schedules:read']);
			const schedule = await issueToken(['schedules:create']);
			const recordingBody = { url: URL_INPUT, waitForLive: false };
			const scheduleBody = { url: 'https://youtu.be/9bZkp7q19f0', scheduledAt: jstInMinutes(60) };

			// 録画の登録
			const posted = await app.request(
				'/api/v1/recordings',
				bearer(create.token, 'POST', recordingBody),
			);
			expect(posted.status).toBe(202);
			const { id } = (await posted.json()) as { id: string };
			expect(
				(await app.request('/api/v1/recordings', bearer(read.token, 'POST', recordingBody))).status,
			).toBe(403);

			// 録画の参照
			expect((await app.request('/api/v1/recordings', bearer(read.token))).status).toBe(200);
			expect((await app.request(`/api/v1/recordings/${id}`, bearer(read.token))).status).toBe(200);
			expect((await app.request('/api/v1/recordings', bearer(create.token))).status).toBe(403);

			// 予約の登録と参照
			const scheduled = await app.request(
				'/api/v1/schedules',
				bearer(schedule.token, 'POST', scheduleBody),
			);
			expect(scheduled.status).toBe(201);
			expect(
				(await app.request('/api/v1/schedules', bearer(create.token, 'POST', scheduleBody))).status,
			).toBe(403);
			expect((await app.request('/api/v1/schedules', bearer(read.token))).status).toBe(200);
		});

		it('スコープの対象外の API（停止・削除・再実行・設定・システム・イベント・ログ）は、どのトークンでも 403', async () => {
			const all = await issueToken([
				'recordings:create',
				'recordings:read',
				'schedules:create',
				'schedules:read',
			]);
			const denied: [string, string][] = [
				['POST', '/api/v1/recordings/x/stop'],
				['POST', '/api/v1/recordings/x/retry'],
				['DELETE', '/api/v1/recordings/x'],
				['GET', '/api/v1/recordings/x/logs'],
				['PATCH', '/api/v1/schedules/x'],
				['DELETE', '/api/v1/schedules/x'],
				['POST', '/api/v1/schedules/x/duplicate'],
				['GET', '/api/v1/settings'],
				['PATCH', '/api/v1/settings'],
				['GET', '/api/v1/system'],
				['GET', '/api/v1/events'],
				['POST', '/api/v1/metadata/resolve'],
			];
			for (const [method, path] of denied) {
				const res = await app.request(
					path,
					bearer(all.token, method, method === 'GET' ? undefined : {}),
				);
				expect([method, path, res.status]).toEqual([method, path, 403]);
				const body = (await res.json()) as { error: { code: string } };
				expect(body.error.code).toBe('INSUFFICIENT_SCOPE');
			}
		});

		it('トークンが正しくない・形式が違えば 401 にし、セッション Cookie があっても使わない', async () => {
			const cookie = authenticatedHeaders(t.db).Cookie ?? '';
			for (const authorization of [
				'Bearer livekeeper_wrong',
				`Bearer livekeeper_${'A'.repeat(43)}`,
				'Basic dXNlcjpwYXNz',
				'Bearer',
			]) {
				const res = await app.request('/api/v1/recordings', {
					headers: { Authorization: authorization, Cookie: cookie },
				});
				expect(res.status).toBe(401);
				expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
			}
			expect(JSON.stringify(log.lines())).not.toContain('livekeeper_wrong');
		});

		it('API トークンの要求は Origin を問わず、セッションの要求は従来どおり Origin を検証する', async () => {
			const created = await issueToken(['recordings:create']);
			const body = JSON.stringify({ url: URL_INPUT, waitForLive: false });
			const withToken = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${created.token}`,
					'Content-Type': 'application/json',
					Origin: 'https://evil.example',
				},
				body,
			});
			expect(withToken.status).toBe(202);

			const withSession = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: {
					...authenticatedHeaders(t.db),
					'Content-Type': 'application/json',
					Origin: 'https://evil.example',
				},
				body,
			});
			expect(withSession.status).toBe(403);
		});

		it('セッションなしで使える API（ログイン）は、Authorization があっても Origin を検証する', async () => {
			const res = await app.request('/api/v1/auth/login', {
				method: 'POST',
				headers: {
					Authorization: 'Bearer x',
					'Content-Type': 'application/json',
					Origin: 'https://evil.example',
				},
				body: JSON.stringify({ password: 'x' }),
			});
			expect(res.status).toBe(403);
		});
	});
});

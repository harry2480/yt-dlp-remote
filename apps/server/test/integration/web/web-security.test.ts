import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { authenticatedHeaders } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

/** CSRF・XSS・CORS の対策（要件定義 §15.4） */
describe('Web のセキュリティ対策', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let webRoot: string;
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream });
	const EVIL_ORIGIN = 'https://evil.example';

	beforeEach(() => {
		t = createTempDatabase();
		webRoot = path.join(t.dir, 'web');
		mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
		writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><div id="root"></div>');
		writeFileSync(path.join(webRoot, 'assets', 'index-abc123.js'), 'console.log(1)');
		writeFileSync(path.join(webRoot, 'sw.js'), 'self.addEventListener("fetch", () => {})');
	});

	afterEach(() => {
		t.dispose();
	});

	function setup() {
		return createApp({ db: t.db, logger, webRoot });
	}

	describe('Content-Security-Policy', () => {
		it('画面の HTML は同一オリジンのスクリプトだけを許し、インライン実行・eval・埋め込みを許さない', async () => {
			const res = await setup().request('/history');
			const csp = res.headers.get('Content-Security-Policy') ?? '';
			expect(csp).toContain("script-src 'self'");
			expect(csp).toContain("object-src 'none'");
			expect(csp).toContain("base-uri 'none'");
			expect(csp).toContain("frame-ancestors 'none'");
			expect(csp).toContain("img-src 'self' https://i.ytimg.com");
			expect(csp).not.toContain('unsafe-inline');
			expect(csp).not.toContain('unsafe-eval');
			expect(csp).not.toMatch(/(^|\s)\*(\s|;|$)/);
			expect(res.headers.get('X-Frame-Options')).toBe('DENY');
			expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
		});

		it('API の応答（成功・エラー・未定義のパス）とアセットは何も読み込ませない', async () => {
			const app = setup();
			const responses = [
				await app.request('/api/v1/system', { headers: authenticatedHeaders(t.db) }),
				await app.request('/api/v1/system'),
				await app.request('/api/v1/unknown', { headers: authenticatedHeaders(t.db) }),
				await app.request('/api/v1/auth/logout', {
					method: 'POST',
					headers: { Origin: EVIL_ORIGIN },
				}),
				await app.request('/assets/index-abc123.js'),
				await app.request('/missing.js'),
			];
			expect(responses.map((res) => res.status)).toEqual([200, 401, 404, 403, 200, 404]);
			for (const res of responses) {
				expect(res.headers.get('Content-Security-Policy')).toBe(
					"default-src 'none'; frame-ancestors 'none'",
				);
				expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
				expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
			}
		});

		it('Service Worker（/sw.js）には、同一オリジンへの接続だけを許す', async () => {
			const res = await setup().request('/sw.js');
			expect(res.status).toBe(200);
			expect(res.headers.get('Content-Security-Policy')).toBe(
				"default-src 'none'; connect-src 'self'; frame-ancestors 'none'",
			);
			expect(res.headers.get('Cache-Control')).toBe('no-cache');
		});
	});

	it('SSE と HEAD の応答にもセキュリティヘッダーを付ける', async () => {
		const app = setup();
		const sse = await app.request('/api/v1/events', { headers: authenticatedHeaders(t.db) });
		expect(sse.headers.get('Content-Type')).toContain('text/event-stream');
		expect(sse.headers.get('Content-Security-Policy')).toBe(
			"default-src 'none'; frame-ancestors 'none'",
		);
		expect(sse.headers.get('X-Content-Type-Options')).toBe('nosniff');
		await sse.body?.cancel();
		const head = await app.request('/history', { method: 'HEAD' });
		expect(head.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
	});

	describe('Cache-Control（§15.4）', () => {
		it('API の応答（成功・認証エラー・Origin の拒否・未定義のパス）は既定でキャッシュさせない', async () => {
			const app = setup();
			const auth = authenticatedHeaders(t.db);
			const responses = [
				await app.request('/api/v1/auth/session', { headers: auth }),
				await app.request('/api/v1/auth/tokens', { headers: auth }),
				await app.request('/api/v1/settings', { headers: auth }),
				await app.request('/api/v1/system', { headers: auth }),
				await app.request('/api/v1/health'),
				await app.request('/api/v1/system'),
				await app.request('/api/v1/unknown', { headers: auth }),
				await app.request('/api/v1/auth/logout', {
					method: 'POST',
					headers: { Origin: EVIL_ORIGIN },
				}),
			];
			expect(responses.map((res) => res.status)).toEqual([200, 200, 200, 200, 200, 401, 404, 403]);
			for (const res of responses) expect(res.headers.get('Cache-Control')).toBe('no-store');
		});

		it('個別に Cache-Control を付けた API の応答（SSE）はその値を使い、画面の応答には付けない', async () => {
			const app = setup();
			const sse = await app.request('/api/v1/events', { headers: authenticatedHeaders(t.db) });
			expect(sse.headers.get('Cache-Control')).toBe('no-cache');
			await sse.body?.cancel();
			const html = await app.request('/history');
			expect(html.headers.get('Cache-Control')).not.toBe('no-store');
		});
	});

	describe('CORS', () => {
		it('別オリジンからの事前確認（preflight）を許可しない', async () => {
			const res = await setup().request('/api/v1/recordings', {
				method: 'OPTIONS',
				headers: {
					Origin: EVIL_ORIGIN,
					'Access-Control-Request-Method': 'POST',
					'Access-Control-Request-Headers': 'content-type',
				},
			});
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
			expect(res.headers.get('Access-Control-Allow-Methods')).toBeNull();
			expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
		});

		it('別オリジンからの GET にも CORS のヘッダーを付けない（応答を読ませない）', async () => {
			const res = await setup().request('/api/v1/system', {
				headers: { ...authenticatedHeaders(t.db), Origin: EVIL_ORIGIN },
			});
			expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
			expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
		});
	});

	describe('CSRF（Cookie 認証の変更系リクエスト）', () => {
		/** 対照の同一オリジンの要求と同じ本文・Content-Type で送り、拒否の理由が送信元だけになるようにする */
		const CHANGE = JSON.stringify({ default_quality: '720p' });

		/** 有効なセッション Cookie を持ったまま、別サイトから送られた要求 */
		function crossSiteHeaders(extra: Record<string, string>): Record<string, string> {
			const { Cookie } = authenticatedHeaders(t.db);
			return { Cookie: Cookie ?? '', 'Content-Type': 'application/json', ...extra };
		}

		async function savedQuality(app: ReturnType<typeof setup>): Promise<string> {
			const res = await app.request('/api/v1/settings', { headers: authenticatedHeaders(t.db) });
			return ((await res.json()) as { settings: { default_quality: string } }).settings
				.default_quality;
		}

		it.each([
			['別オリジンの Origin', { Origin: EVIL_ORIGIN }],
			['末尾が似た別ホストの Origin', { Origin: 'http://localhost.evil.example' }],
			['Origin: null（サンドボックスやリダイレクト経由）', { Origin: 'null' }],
			['Origin が無く、Sec-Fetch-Site が cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
			['Origin が無く、Sec-Fetch-Site が same-site', { 'Sec-Fetch-Site': 'same-site' }],
			['Origin も Sec-Fetch-Site も無い', {}],
		])('%s からの設定の変更を 403 で拒否し、何も変えない', async (_name, headers) => {
			const app = setup();
			const res = await app.request('/api/v1/settings', {
				method: 'PATCH',
				headers: crossSiteHeaders(headers),
				body: CHANGE,
			});
			expect(res.status).toBe(403);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
				'ORIGIN_NOT_ALLOWED',
			);
			expect(await savedQuality(app)).toBe('1080p');
		});

		it('同一オリジンからの同じ要求は受け付ける（対照）', async () => {
			const app = setup();
			const res = await app.request('/api/v1/settings', {
				method: 'PATCH',
				headers: crossSiteHeaders({ Origin: 'http://localhost' }),
				body: CHANGE,
			});
			expect(res.status).toBe(200);
			expect(await savedQuality(app)).toBe('720p');
		});

		it('公開オリジンを設定した場合は、スキーム違い・Host を偽った要求を拒否する', async () => {
			const app = createApp({ db: t.db, logger, allowedOrigins: ['https://mac.example.ts.net'] });
			const send = (headers: Record<string, string>) =>
				app.request('https://mac.example.ts.net/api/v1/settings', {
					method: 'PATCH',
					headers: crossSiteHeaders(headers),
					body: CHANGE,
				});
			// スキームだけ違う
			expect((await send({ Origin: 'http://mac.example.ts.net' })).status).toBe(403);
			// DNS リバインディング：Host と Origin を攻撃者のドメインにそろえる
			expect((await send({ Origin: EVIL_ORIGIN, Host: 'evil.example' })).status).toBe(403);
			expect(await savedQuality(app)).toBe('1080p');
			expect((await send({ Origin: 'https://mac.example.ts.net' })).status).toBe(200);
		});

		it('別オリジンからのログアウトでセッションを失効させない', async () => {
			const app = setup();
			const headers = authenticatedHeaders(t.db);
			const logout = await app.request('/api/v1/auth/logout', {
				method: 'POST',
				headers: { Cookie: headers.Cookie ?? '', Origin: EVIL_ORIGIN },
			});
			expect(logout.status).toBe(403);
			const session = await app.request('/api/v1/auth/session', { headers });
			expect(session.status).toBe(200);
		});
	});
});

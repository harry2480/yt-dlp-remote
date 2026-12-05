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
		/** 有効なセッション Cookie を持ったまま、別サイトから送られた要求 */
		function crossSiteHeaders(extra: Record<string, string>): Record<string, string> {
			const { Cookie } = authenticatedHeaders(t.db);
			return { Cookie: Cookie ?? '', 'Content-Type': 'text/plain', ...extra };
		}

		it.each([
			['別オリジンの Origin', { Origin: EVIL_ORIGIN }],
			['Origin: null（サンドボックスやリダイレクト経由）', { Origin: 'null' }],
			['Origin が無く、Sec-Fetch-Site が cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
			['Origin が無く、Sec-Fetch-Site が same-site', { 'Sec-Fetch-Site': 'same-site' }],
			['Origin も Sec-Fetch-Site も無い', {}],
		])('%s からの録画の登録を 403 で拒否し、何も登録しない', async (_name, headers) => {
			const app = setup();
			const res = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: crossSiteHeaders(headers),
				body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
			});
			expect(res.status).toBe(403);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
				'ORIGIN_NOT_ALLOWED',
			);
			const list = await app.request('/api/v1/recordings', {
				headers: authenticatedHeaders(t.db),
			});
			expect(((await list.json()) as { total: number }).total).toBe(0);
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

		it('同一オリジンからの要求は受け付ける', async () => {
			const res = await setup().request('/api/v1/settings', {
				method: 'PATCH',
				headers: { ...authenticatedHeaders(t.db), 'Content-Type': 'application/json' },
				body: JSON.stringify({ default_quality: '720p' }),
			});
			expect(res.status).toBe(200);
		});
	});
});

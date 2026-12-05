import { describe, expect, it } from 'vitest';
import { handleFetch, isCacheableRequest, isCacheableResponse, OFFLINE_URL } from './cache-policy';

const ORIGIN = 'https://mac.example.ts.net';

function get(path: string, init: RequestInit = {}) {
	return { method: init.method ?? 'GET', url: `${ORIGIN}${path}` };
}

describe('isCacheableRequest', () => {
	it('静的アセット（assets/・アイコン・マニフェスト・オフライン画面）はキャッシュする', () => {
		expect(isCacheableRequest(get('/assets/index-abc123.js'), ORIGIN)).toBe(true);
		expect(isCacheableRequest(get('/icons/icon-192.png'), ORIGIN)).toBe(true);
		expect(isCacheableRequest(get('/manifest.webmanifest'), ORIGIN)).toBe(true);
		expect(isCacheableRequest(get(OFFLINE_URL), ORIGIN)).toBe(true);
	});

	it('API（認証・機密情報・録画動画・変更系を含む）はキャッシュしない', () => {
		for (const path of [
			'/api/v1/auth/session',
			'/api/v1/auth/tokens',
			'/api/v1/settings',
			'/api/v1/recordings',
			'/api/v1/recordings/r1/files/f1/video',
			'/api/v1/recordings/r1/files/f1/download',
			'/api/v1/events',
		]) {
			expect(isCacheableRequest(get(path), ORIGIN)).toBe(false);
		}
		expect(isCacheableRequest(get('/api/v1/recordings', { method: 'POST' }), ORIGIN)).toBe(false);
	});

	it('画面の HTML・GET 以外・別オリジン・問い合わせ付き・Range 付きはキャッシュしない', () => {
		expect(isCacheableRequest(get('/'), ORIGIN)).toBe(false);
		expect(isCacheableRequest(get('/history'), ORIGIN)).toBe(false);
		expect(isCacheableRequest(get('/assets/a.js', { method: 'POST' }), ORIGIN)).toBe(false);
		expect(
			isCacheableRequest({ method: 'GET', url: 'https://i.ytimg.com/vi/x/hq.jpg' }, ORIGIN),
		).toBe(false);
		expect(isCacheableRequest(get('/assets/a.js?x=1'), ORIGIN)).toBe(false);
		expect(isCacheableRequest({ ...get('/assets/a.js'), hasRange: true }, ORIGIN)).toBe(false);
	});
});

describe('isCacheableResponse', () => {
	const ok = (headers: Record<string, string> = {}, status = 200, type = 'basic') => ({
		status,
		type,
		headers: new Headers(headers),
	});

	it('同一オリジンの完全な応答だけをキャッシュする', () => {
		expect(isCacheableResponse(ok())).toBe(true);
		expect(isCacheableResponse(ok({}, 206))).toBe(false);
		expect(isCacheableResponse(ok({}, 404))).toBe(false);
		expect(isCacheableResponse(ok({}, 200, 'opaque'))).toBe(false);
	});

	it('保存を禁じた応答・Cookie を設定する応答はキャッシュしない', () => {
		expect(isCacheableResponse(ok({ 'Cache-Control': 'no-store' }))).toBe(false);
		expect(isCacheableResponse(ok({ 'Cache-Control': 'private, max-age=60' }))).toBe(false);
		expect(isCacheableResponse(ok({ 'Set-Cookie': 'ytlr_session=x' }))).toBe(false);
	});
});

describe('handleFetch', () => {
	function deps(responses: Record<string, Response | Error>) {
		const cache = new Map<string, Response>();
		const fetched: string[] = [];
		return {
			cache,
			fetched,
			deps: {
				origin: ORIGIN,
				fetch: async (request: Request) => {
					fetched.push(request.url);
					const value = responses[new URL(request.url).pathname];
					if (!value || value instanceof Error) throw value ?? new Error('offline');
					return value;
				},
				match: async (key: Request | string) => {
					const url = typeof key === 'string' ? `${ORIGIN}${key}` : key.url;
					return cache.get(url)?.clone();
				},
				put: async (request: Request, response: Response) => {
					cache.set(request.url, response);
				},
			},
		};
	}

	it('API の応答は扱わず（ブラウザに任せ）、キャッシュに入れない', () => {
		const d = deps({});
		const request = new Request(`${ORIGIN}/api/v1/auth/session`);
		expect(handleFetch(request, d.deps)).toBeNull();
		const post = new Request(`${ORIGIN}/api/v1/recordings`, { method: 'POST', body: '{}' });
		expect(handleFetch(post, d.deps)).toBeNull();
		expect(d.cache.size).toBe(0);
	});

	it('静的アセットは一度取ればキャッシュから返す', async () => {
		const d = deps({ '/assets/a.js': new Response('code', { status: 200 }) });
		// テストの Response の type は 'default' のため、同一オリジン（basic）として扱わせる
		Object.defineProperty(Response.prototype, 'type', { value: 'basic', configurable: true });
		try {
			const first = await handleFetch(new Request(`${ORIGIN}/assets/a.js`), d.deps);
			expect(await first?.text()).toBe('code');
			const second = await handleFetch(new Request(`${ORIGIN}/assets/a.js`), d.deps);
			expect(await second?.text()).toBe('code');
			expect(d.fetched).toHaveLength(1);
		} finally {
			delete (Response.prototype as { type?: string }).type;
		}
	});

	it('画面の移動はキャッシュせず、つながらなければオフライン画面を返す', async () => {
		const d = deps({});
		d.cache.set(`${ORIGIN}${OFFLINE_URL}`, new Response('offline page'));
		const request = new Request(`${ORIGIN}/history`);
		Object.defineProperty(request, 'mode', { value: 'navigate' });
		const response = await handleFetch(request, d.deps);
		expect(await response?.text()).toBe('offline page');
		expect([...d.cache.keys()]).toEqual([`${ORIGIN}${OFFLINE_URL}`]);
	});
});

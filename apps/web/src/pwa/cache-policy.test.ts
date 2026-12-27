import { describe, expect, it } from 'vitest';
import {
	handleFetch,
	isCacheableRequest,
	isCacheableResponse,
	OFFLINE_URL,
	staleCacheNames,
} from './cache-policy';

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
		expect(isCacheableResponse(ok({ 'Set-Cookie': 'livekeeper_session=x' }))).toBe(false);
	});
});

describe('staleCacheNames', () => {
	it('このアプリの古い版のキャッシュだけを消す', () => {
		expect(
			staleCacheNames(
				['livekeeper-static-old', 'livekeeper-static-new', 'other-app'],
				'livekeeper-static-new',
			),
		).toEqual(['livekeeper-static-old']);
	});
});

describe('handleFetch', () => {
	/** Service Worker の中の応答と同じく、同一オリジン（basic）の応答を作る */
	function basic(body: string, status = 200): Response {
		const response = new Response(body, { status });
		Object.defineProperty(response, 'type', { value: 'basic' });
		return response;
	}

	function deps(responses: Record<string, Response | Error>, options: { putFails?: boolean } = {}) {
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
					if (options.putFails) throw new DOMException('quota', 'QuotaExceededError');
					cache.set(request.url, response);
				},
			},
		};
	}

	function navigate(path: string): Request {
		const request = new Request(`${ORIGIN}${path}`);
		Object.defineProperty(request, 'mode', { value: 'navigate' });
		return request;
	}

	it('API の要求は、移動（ダウンロード・動画を開く）も含めて扱わず、キャッシュに入れない', () => {
		const d = deps({});
		expect(handleFetch(new Request(`${ORIGIN}/api/v1/auth/session`), d.deps)).toBeNull();
		const post = new Request(`${ORIGIN}/api/v1/recordings`, { method: 'POST', body: '{}' });
		expect(handleFetch(post, d.deps)).toBeNull();
		expect(handleFetch(navigate('/api/v1/recordings/r1/files/f1/download'), d.deps)).toBeNull();
		expect(d.cache.size).toBe(0);
	});

	it('ハッシュ付きのアセットは一度取ればキャッシュから返す', async () => {
		const d = deps({ '/assets/a.js': basic('code') });
		const first = await handleFetch(new Request(`${ORIGIN}/assets/a.js`), d.deps);
		expect(await first?.text()).toBe('code');
		await Promise.resolve();
		const second = await handleFetch(new Request(`${ORIGIN}/assets/a.js`), d.deps);
		expect(await second?.text()).toBe('code');
		expect(d.fetched).toHaveLength(1);
	});

	it('キャッシュへの保存に失敗しても、取った応答は返す', async () => {
		const d = deps({ '/assets/a.js': basic('code') }, { putFails: true });
		const response = await handleFetch(new Request(`${ORIGIN}/assets/a.js`), d.deps);
		expect(await response?.text()).toBe('code');
	});

	it('アイコンなどはネットワークを先に見て、つながらなければキャッシュから返す', async () => {
		const d = deps({ '/icons/icon-192.png': new Error('offline') });
		d.cache.set(`${ORIGIN}/icons/icon-192.png`, basic('old icon'));
		const response = await handleFetch(new Request(`${ORIGIN}/icons/icon-192.png`), d.deps);
		expect(await response?.text()).toBe('old icon');
	});

	it('画面の移動はネットワークの応答をそのまま返し、キャッシュに入れない', async () => {
		const d = deps({ '/history': basic('<html>') });
		const response = await handleFetch(navigate('/history'), d.deps);
		expect(await response?.text()).toBe('<html>');
		expect(d.cache.size).toBe(0);
	});

	it('画面の移動でつながらない・サーバーが応答しない（502〜504）ときはオフライン画面を返す', async () => {
		for (const failure of [new Error('offline'), basic('Bad Gateway', 502), basic('', 504)]) {
			const d = deps({ '/history': failure });
			d.cache.set(`${ORIGIN}${OFFLINE_URL}`, basic('offline page'));
			const response = await handleFetch(navigate('/history'), d.deps);
			expect(await response?.text()).toBe('offline page');
		}
	});
});

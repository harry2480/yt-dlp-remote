import { describe, expect, it } from 'vitest';
import { createMetadataResolver } from './youtube-metadata';

const VIDEO_ID = 'dQw4w9WgXcQ';

function jsonResponse(body: unknown, init: ResponseInit = {}) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'content-type': 'application/json' },
		...init,
	});
}

describe('createMetadataResolver', () => {
	it('動画 ID から組み立てた正規の URL だけを oEmbed に問い合わせる', async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const resolver = createMetadataResolver({
			fetch: async (url, init) => {
				calls.push({ url, init });
				return jsonResponse({
					title: '  配信タイトル  ',
					author_name: 'チャンネル',
					thumbnail_url: 'https://evil.example/x.jpg',
				});
			},
		});
		expect(await resolver.resolve(VIDEO_ID)).toEqual({
			title: '配信タイトル',
			channelName: 'チャンネル',
			thumbnailUrl: `https://i.ytimg.com/vi/${VIDEO_ID}/hqdefault.jpg`,
		});
		const requested = new URL(calls[0]?.url ?? '');
		expect(requested.origin + requested.pathname).toBe('https://www.youtube.com/oembed');
		expect(requested.searchParams.get('url')).toBe(`https://www.youtube.com/watch?v=${VIDEO_ID}`);
		expect(calls[0]?.init.redirect).toBe('error');
	});

	it('不正な動画 ID では問い合わせない', async () => {
		let called = false;
		const resolver = createMetadataResolver({
			fetch: async () => {
				called = true;
				return jsonResponse({ title: 'x' });
			},
		});
		expect(await resolver.resolve('../../etc')).toBeNull();
		expect(called).toBe(false);
	});

	it('取得に失敗したら null を返し、例外を投げない', async () => {
		const cases: (() => Promise<Response>)[] = [
			async () => new Response('not found', { status: 404 }),
			async () => new Response('not json'),
			async () => jsonResponse({ author_name: 'タイトルが無い' }),
			async () => new Response('x'.repeat(70 * 1024)),
			async () => {
				throw new TypeError('fetch failed');
			},
		];
		for (const response of cases) {
			const resolver = createMetadataResolver({ fetch: response });
			expect(await resolver.resolve(VIDEO_ID)).toBeNull();
		}
	});

	it('取得できた結果は一定時間使い回し、失敗は使い回さない', async () => {
		let time = 0;
		let calls = 0;
		let fail = true;
		const resolver = createMetadataResolver({
			now: () => time,
			fetch: async () => {
				calls += 1;
				return fail ? new Response('', { status: 500 }) : jsonResponse({ title: 't' });
			},
		});
		expect(await resolver.resolve(VIDEO_ID)).toBeNull();
		fail = false;
		expect(await resolver.resolve(VIDEO_ID)).not.toBeNull();
		expect(await resolver.resolve(VIDEO_ID)).not.toBeNull();
		expect(calls).toBe(2);
		time = 11 * 60_000;
		await resolver.resolve(VIDEO_ID);
		expect(calls).toBe(3);
	});
});

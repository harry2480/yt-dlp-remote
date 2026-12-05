import type { ResolveMetadataResponse } from '@app/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createMetadataResolver } from '../../../src/system/youtube-metadata';
import { authenticatedHeaders, TEST_ORIGIN } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

const VIDEO_ID = 'dQw4w9WgXcQ';

describe('メタデータ API', () => {
	let t: ReturnType<typeof createTempDatabase>;
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream });
	let requested: string[];

	beforeEach(() => {
		t = createTempDatabase();
		requested = [];
	});

	afterEach(() => {
		t.dispose();
	});

	function setup(available = true) {
		const metadata = createMetadataResolver({
			fetch: async (url) => {
				requested.push(url);
				return available
					? new Response(JSON.stringify({ title: '配信', author_name: 'チャンネル' }))
					: new Response('', { status: 401 });
			},
		});
		return createApp({ db: t.db, logger, metadata });
	}

	async function resolve(app: ReturnType<typeof setup>, url: unknown) {
		return app.request('/api/v1/metadata/resolve', {
			method: 'POST',
			headers: { ...authenticatedHeaders(t.db), 'Content-Type': 'application/json' },
			body: JSON.stringify({ url }),
		});
	}

	it('正規の URL とメタデータを返す', async () => {
		const res = await resolve(setup(), `https://youtu.be/${VIDEO_ID}?si=tracking`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual<ResolveMetadataResponse>({
			videoId: VIDEO_ID,
			url: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
			metadata: {
				title: '配信',
				channelName: 'チャンネル',
				thumbnailUrl: `https://i.ytimg.com/vi/${VIDEO_ID}/hqdefault.jpg`,
			},
		});
		// 問い合わせ先は固定のエンドポイントで、利用者の URL（クエリ）を含めない
		expect(requested).toHaveLength(1);
		expect(requested[0]).not.toContain('tracking');
		expect(requested[0]?.startsWith('https://www.youtube.com/oembed?')).toBe(true);
	});

	it('メタデータを取得できなくても URL の検証結果を返す', async () => {
		const res = await resolve(setup(false), `https://www.youtube.com/live/${VIDEO_ID}`);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ videoId: VIDEO_ID, metadata: null });
	});

	it('YouTube 以外の URL は取得せずに 400 を返す', async () => {
		const app = setup();
		for (const url of [
			'http://169.254.169.254/latest/meta-data',
			'https://evil.example/watch?v=x',
			'not a url',
		]) {
			const res = await resolve(app, url);
			expect(res.status, url).toBe(400);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
				'INVALID_YOUTUBE_URL',
			);
		}
		expect((await resolve(app, 123)).status).toBe(400);
		expect(requested).toHaveLength(0);
	});

	it('ログインしていなければ 401 を返す', async () => {
		const res = await setup().request('/api/v1/metadata/resolve', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN },
			body: JSON.stringify({ url: `https://youtu.be/${VIDEO_ID}` }),
		});
		expect(res.status).toBe(401);
		expect(requested).toHaveLength(0);
	});
});

import type {
	ChannelListResponse,
	ChannelResponse,
	CreateApiTokenResponse,
	SettingsResponse,
} from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { channels, events } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { authenticatedHeaders, TEST_ORIGIN } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

const CHANNEL_ID = 'UCabcdefghijklmnopqrstuv';
const OTHER_CHANNEL_ID = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';

describe('チャンネル API', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let app: ReturnType<typeof createApp>;

	beforeEach(() => {
		t = createTempDatabase();
		app = createApp({
			db: t.db,
			logger: createLogger({ destination: createMemoryStream().stream }),
		});
	});

	afterEach(() => {
		t.dispose();
	});

	function send(
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = authenticatedHeaders(t.db),
	) {
		return app.request(`/api/v1/channels${path}`, {
			method,
			headers: { 'Content-Type': 'application/json', ...headers },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	async function create(body: Record<string, unknown> = {}) {
		const res = await send('POST', '', { youtubeChannelId: CHANNEL_ID, name: '配信者', ...body });
		return { res, body: (await res.json()) as ChannelResponse };
	}

	function row(id: string) {
		return t.db.select().from(channels).where(eq(channels.id, id)).get();
	}

	function channelEvents() {
		return t.db
			.select()
			.from(events)
			.all()
			.filter((e) => e.eventType.startsWith('channel.'))
			.map((e) => e.eventType);
	}

	it('登録すると 201 とチャンネルを返し、キーワードは JSON 配列で保存する', async () => {
		const { res, body } = await create({
			quality: '720p',
			includeKeywords: ['歌枠', ' 歌枠 ', 'ゲーム'],
			excludeKeywords: ['切り抜き'],
		});
		expect(res.status).toBe(201);
		expect(body).toMatchObject({
			youtubeChannelId: CHANNEL_ID,
			name: '配信者',
			url: `https://www.youtube.com/channel/${CHANNEL_ID}`,
			enabled: true,
			quality: '720p',
			includeKeywords: ['歌枠', 'ゲーム'],
			excludeKeywords: ['切り抜き'],
			lastCheckedAt: null,
			lastError: null,
			consecutiveErrors: 0,
		});
		const saved = row(body.id);
		expect(saved?.includeKeywords).toBe('["歌枠","ゲーム"]');
		expect(saved?.excludeKeywords).toBe('["切り抜き"]');
		expect(saved?.createdAt.toISOString()).toBe(body.createdAt);
		expect(channelEvents()).toEqual(['channel.created']);
	});

	it('省略した項目は既定値（有効・1080p・キーワードなし）で登録する', async () => {
		const { body } = await create();
		expect(body).toMatchObject({
			enabled: true,
			quality: '1080p',
			includeKeywords: [],
			excludeKeywords: [],
		});
	});

	it.each([
		['UC で始まらない', { youtubeChannelId: 'XXabcdefghijklmnopqrstuv' }],
		['短すぎる', { youtubeChannelId: 'UCabc' }],
		['使えない文字を含む', { youtubeChannelId: 'UCabcdefghijklmnopqrst/v' }],
		[
			'URL（チャンネル ID だけを受け付ける）',
			{ youtubeChannelId: `https://evil.example/${CHANNEL_ID}` },
		],
		['名前が空', { name: '' }],
		['画質が定義外', { quality: '4320p' }],
		['未知の項目', { sourceUrl: 'https://evil.example/' }],
	])('%s入力は 400 を返し、保存しない', async (_name, body) => {
		const { res, body: error } = await create(body);
		expect(res.status).toBe(400);
		expect(error).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
		expect(t.db.select().from(channels).all()).toHaveLength(0);
	});

	it('JSON でない本文は 400 を返す', async () => {
		const res = await app.request('/api/v1/channels', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: '{',
		});
		expect(res.status).toBe(400);
	});

	it('同じチャンネル ID は 409 を返し、登録済みのチャンネルの ID を含める', async () => {
		const first = await create();
		const second = await create({ name: '別名' });
		expect(second.res.status).toBe(409);
		expect(second.body).toMatchObject({
			error: { code: 'CHANNEL_CONFLICT', details: { channelId: first.body.id } },
		});
		expect(t.db.select().from(channels).all()).toHaveLength(1);
	});

	it('一覧は登録した順に返し、詳細は無ければ 404', async () => {
		const first = await create();
		const second = await create({ youtubeChannelId: OTHER_CHANNEL_ID, name: '二つ目' });
		const list = (await (await send('GET', '')).json()) as ChannelListResponse;
		expect(list.items.map((c) => c.id)).toEqual([first.body.id, second.body.id]);
		expect(await (await send('GET', `/${first.body.id}`)).json()).toEqual(first.body);
		const missing = await send('GET', '/missing');
		expect(missing.status).toBe(404);
		expect(await missing.json()).toMatchObject({ error: { code: 'CHANNEL_NOT_FOUND' } });
	});

	it('名前・画質・キーワードを変更でき、変えていない項目と監視の状態は保つ', async () => {
		const { body: created } = await create({ includeKeywords: ['歌枠'] });
		t.db
			.update(channels)
			.set({ consecutiveErrors: 2, lastError: '確認に失敗しました' })
			.where(eq(channels.id, created.id))
			.run();
		const res = await send('PATCH', `/${created.id}`, {
			name: '新しい名前',
			quality: 'best',
			excludeKeywords: ['告知'],
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as ChannelResponse;
		expect(body).toMatchObject({
			name: '新しい名前',
			quality: 'best',
			includeKeywords: ['歌枠'],
			excludeKeywords: ['告知'],
			enabled: true,
			consecutiveErrors: 2,
			lastError: '確認に失敗しました',
			youtubeChannelId: CHANNEL_ID,
		});
		expect(await (await send('GET', `/${created.id}`)).json()).toEqual(body);
	});

	it('有効・無効を切り替えられ、同じ内容を再送しても結果は変わらない', async () => {
		const { body: created } = await create();
		for (let i = 0; i < 2; i++) {
			const res = await send('PATCH', `/${created.id}`, { enabled: false });
			expect(res.status).toBe(200);
			expect(((await res.json()) as ChannelResponse).enabled).toBe(false);
		}
		expect(row(created.id)?.enabled).toBe(false);
		const enabled = await send('PATCH', `/${created.id}`, { enabled: true });
		expect(((await enabled.json()) as ChannelResponse).enabled).toBe(true);
	});

	it('チャンネル ID の変更・空の変更・存在しないチャンネルの変更を拒否する', async () => {
		const { body: created } = await create();
		expect(
			(await send('PATCH', `/${created.id}`, { youtubeChannelId: OTHER_CHANNEL_ID })).status,
		).toBe(400);
		expect((await send('PATCH', `/${created.id}`, {})).status).toBe(400);
		expect((await send('PATCH', '/missing', { enabled: false })).status).toBe(404);
		expect(row(created.id)?.youtubeChannelId).toBe(CHANNEL_ID);
	});

	it('削除すると 204 を返し、再送には 404 を返す。削除後は同じチャンネルを登録し直せる', async () => {
		const { body: created } = await create();
		const res = await send('DELETE', `/${created.id}`);
		expect(res.status).toBe(204);
		expect(row(created.id)).toBeUndefined();
		expect((await send('DELETE', `/${created.id}`)).status).toBe(404);
		expect(channelEvents()).toEqual(['channel.created', 'channel.deleted']);
		expect((await create()).res.status).toBe(201);
	});

	it('ログインしていなければ 401、別オリジンからの変更は 403 を返す', async () => {
		expect((await send('GET', '', undefined, {})).status).toBe(401);
		const Cookie = authenticatedHeaders(t.db).Cookie ?? '';
		const res = await send(
			'POST',
			'',
			{ youtubeChannelId: CHANNEL_ID, name: 'x' },
			{ Cookie, Origin: 'https://evil.example' },
		);
		expect(res.status).toBe(403);
		expect(t.db.select().from(channels).all()).toHaveLength(0);
		// 同一オリジンからの要求は受け付ける
		expect(
			(
				await send(
					'POST',
					'',
					{ youtubeChannelId: CHANNEL_ID, name: 'x' },
					{ Cookie, Origin: TEST_ORIGIN },
				)
			).status,
		).toBe(201);
	});

	it('API トークンでは使えない（スコープが無い）', async () => {
		const issued = await app.request('/api/v1/auth/tokens', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ name: 'iPhone', scopes: ['recordings:create', 'schedules:read'] }),
		});
		const { token } = (await issued.json()) as CreateApiTokenResponse;
		const res = await app.request('/api/v1/channels', {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(403);
	});
});

describe('channel_check_interval の設定（§19）', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let app: ReturnType<typeof createApp>;

	beforeEach(() => {
		t = createTempDatabase();
		app = createApp({
			db: t.db,
			logger: createLogger({ destination: createMemoryStream().stream }),
		});
	});

	afterEach(() => {
		t.dispose();
	});

	function patch(body: unknown) {
		return app.request('/api/v1/settings', {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify(body),
		});
	}

	it('既定は 5 分（300 秒）', async () => {
		const res = await app.request('/api/v1/settings', { headers: authenticatedHeaders(t.db) });
		expect(((await res.json()) as SettingsResponse).settings.channel_check_interval).toBe(300);
	});

	it('3 分以上なら変更でき、3 分未満は 400 を返して変えない', async () => {
		const ok = await patch({ channel_check_interval: 180 });
		expect(ok.status).toBe(200);
		expect(((await ok.json()) as SettingsResponse).settings.channel_check_interval).toBe(180);
		const tooShort = await patch({ channel_check_interval: 179 });
		expect(tooShort.status).toBe(400);
		expect(await tooShort.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
		const res = await app.request('/api/v1/settings', { headers: authenticatedHeaders(t.db) });
		expect(((await res.json()) as SettingsResponse).settings.channel_check_interval).toBe(180);
	});
});

import type {
	ChannelResponse,
	ChannelRuleListResponse,
	ChannelRuleResponse,
	CreateApiTokenResponse,
} from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { channelRules, events } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { authenticatedHeaders, TEST_ORIGIN } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

const CHANNEL_ID = 'UCabcdefghijklmnopqrstuv';
const OTHER_CHANNEL_ID = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';
const RULE = { daysOfWeek: [5], startTime: '23:00', durationMinutes: 180 };

describe('定期録画ルール API', () => {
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

	async function createChannel(youtubeChannelId = CHANNEL_ID): Promise<string> {
		const res = await send('POST', '', { youtubeChannelId, name: '配信者' });
		expect(res.status).toBe(201);
		return ((await res.json()) as ChannelResponse).id;
	}

	async function createRule(channelId: string, body: Record<string, unknown> = RULE) {
		const res = await send('POST', `/${channelId}/rules`, body);
		return { res, body: (await res.json()) as ChannelRuleResponse };
	}

	function row(id: string) {
		return t.db.select().from(channelRules).where(eq(channelRules.id, id)).get();
	}

	function ruleEvents() {
		return t.db
			.select()
			.from(events)
			.all()
			.filter((e) => e.eventType.startsWith('channel_rule.'))
			.map((e) => e.eventType);
	}

	it('登録すると 201 とルールを返し、曜日は JSON 配列、時刻と日付は Asia/Tokyo の文字列で保存する', async () => {
		const channelId = await createChannel();
		const { res, body } = await createRule(channelId, {
			daysOfWeek: [6, 0, 0],
			startTime: '23:00',
			durationMinutes: 180,
			validUntil: '2027-03-31',
		});
		expect(res.status).toBe(201);
		expect(body).toMatchObject({
			channelId,
			daysOfWeek: [0, 6],
			startTime: '23:00',
			durationMinutes: 180,
			validUntil: '2027-03-31',
			enabled: true,
		});
		const saved = row(body.id);
		expect(saved?.daysOfWeek).toBe('[0,6]');
		expect(saved?.validUntil).toBe('2027-03-31');
		expect(saved?.createdAt.toISOString()).toBe(body.createdAt);
		expect(ruleEvents()).toEqual(['channel_rule.created']);
	});

	it('1 つのチャンネルに複数のルールを付けられ、一覧はそのチャンネルのルールを登録した順に返す', async () => {
		const channelId = await createChannel();
		const otherId = await createChannel(OTHER_CHANNEL_ID);
		const first = await createRule(channelId);
		const second = await createRule(channelId, { ...RULE, daysOfWeek: [0, 1, 2, 3, 4, 5, 6] });
		await createRule(otherId);

		const res = await send('GET', `/${channelId}/rules`);
		expect(res.status).toBe(200);
		const list = (await res.json()) as ChannelRuleListResponse;
		expect(list.items.map((r) => r.id)).toEqual([first.body.id, second.body.id]);
	});

	it('入力が正しくなければ 400、チャンネルが無ければ 404 を返す', async () => {
		const channelId = await createChannel();
		for (const body of [
			{ ...RULE, daysOfWeek: [] },
			{ ...RULE, startTime: '24:00' },
			{ ...RULE, durationMinutes: 0 },
			{ ...RULE, durationMinutes: 1441 },
			{ ...RULE, validUntil: '2027-02-30' },
			{ ...RULE, unknown: true },
		]) {
			const { res } = await createRule(channelId, body);
			expect(res.status).toBe(400);
		}
		const missing = await createRule('missing');
		expect(missing.res.status).toBe(404);
		expect(missing.body).toMatchObject({ error: { code: 'CHANNEL_NOT_FOUND' } });
		expect((await send('GET', '/missing/rules')).status).toBe(404);
		expect(t.db.select().from(channelRules).all()).toHaveLength(0);
	});

	it('変更する項目だけを変え、有効期限を null で無期限に戻せる', async () => {
		const channelId = await createChannel();
		const { body: created } = await createRule(channelId, { ...RULE, validUntil: '2027-01-31' });

		const res = await send('PATCH', `/${channelId}/rules/${created.id}`, {
			startTime: '21:30',
			validUntil: null,
			enabled: false,
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			id: created.id,
			daysOfWeek: [5],
			startTime: '21:30',
			durationMinutes: 180,
			validUntil: null,
			enabled: false,
		});
		expect(row(created.id)).toMatchObject({ startTime: '21:30', validUntil: null, enabled: false });
		expect(ruleEvents()).toEqual(['channel_rule.created', 'channel_rule.updated']);

		expect((await send('PATCH', `/${channelId}/rules/${created.id}`, {})).status).toBe(400);
		expect(
			(await send('PATCH', `/${channelId}/rules/${created.id}`, { channelId: 'x' })).status,
		).toBe(400);
	});

	it('別のチャンネルのルールは変更・削除できない（404）', async () => {
		const channelId = await createChannel();
		const otherId = await createChannel(OTHER_CHANNEL_ID);
		const { body: created } = await createRule(channelId);

		const patched = await send('PATCH', `/${otherId}/rules/${created.id}`, { enabled: false });
		expect(patched.status).toBe(404);
		expect(await patched.json()).toMatchObject({ error: { code: 'CHANNEL_RULE_NOT_FOUND' } });
		expect((await send('DELETE', `/${otherId}/rules/${created.id}`)).status).toBe(404);
		expect(row(created.id)?.enabled).toBe(true);
	});

	it('削除すると 204 を返し、再送には 404 を返す', async () => {
		const channelId = await createChannel();
		const { body: created } = await createRule(channelId);
		expect((await send('DELETE', `/${channelId}/rules/${created.id}`)).status).toBe(204);
		expect(row(created.id)).toBeUndefined();
		expect((await send('DELETE', `/${channelId}/rules/${created.id}`)).status).toBe(404);
		expect(ruleEvents()).toEqual(['channel_rule.created', 'channel_rule.deleted']);
	});

	it('チャンネルを削除すると、そのチャンネルのルールも削除する', async () => {
		const channelId = await createChannel();
		const otherId = await createChannel(OTHER_CHANNEL_ID);
		await createRule(channelId);
		const { body: kept } = await createRule(otherId);

		expect((await send('DELETE', `/${channelId}`)).status).toBe(204);
		expect(
			t.db
				.select()
				.from(channelRules)
				.all()
				.map((r) => r.id),
		).toEqual([kept.id]);
	});

	it('ログインしていなければ 401、別オリジンからの変更は 403 を返す', async () => {
		const channelId = await createChannel();
		expect((await send('GET', `/${channelId}/rules`, undefined, {})).status).toBe(401);
		const Cookie = authenticatedHeaders(t.db).Cookie ?? '';
		const denied = await send('POST', `/${channelId}/rules`, RULE, {
			Cookie,
			Origin: 'https://evil.example',
		});
		expect(denied.status).toBe(403);
		expect(t.db.select().from(channelRules).all()).toHaveLength(0);
		const allowed = await send('POST', `/${channelId}/rules`, RULE, {
			Cookie,
			Origin: TEST_ORIGIN,
		});
		expect(allowed.status).toBe(201);
	});

	it('API トークンでは使えない（スコープが無い）', async () => {
		const channelId = await createChannel();
		const issued = await app.request('/api/v1/auth/tokens', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ name: 'iPhone', scopes: ['recordings:create', 'schedules:read'] }),
		});
		const { token } = (await issued.json()) as CreateApiTokenResponse;
		const res = await app.request(`/api/v1/channels/${channelId}/rules`, {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(403);
	});
});

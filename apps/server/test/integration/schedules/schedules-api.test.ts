import type { ScheduleResponse } from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { recordings, schedules } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { authenticatedHeaders } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

const VIDEO = 'dQw4w9WgXcQ';
const URL_INPUT = `https://youtu.be/${VIDEO}`;

function future(minutes: number) {
	return new Date(Date.now() + minutes * 60_000);
}

/** JST のオフセット付き表記 */
function jst(date: Date) {
	return new Date(date.getTime() + 9 * 60 * 60_000).toISOString().replace('Z', '+09:00');
}

describe('予約 API', () => {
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

	function send(method: string, url: string, body?: unknown) {
		return app.request(`/api/v1/schedules${url}`, {
			method,
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	async function create(body: Record<string, unknown> = {}) {
		const res = await send('POST', '', { url: URL_INPUT, scheduledAt: jst(future(60)), ...body });
		return { res, body: (await res.json()) as ScheduleResponse };
	}

	function row(id: string) {
		return t.db.select().from(schedules).where(eq(schedules.id, id)).get();
	}

	it('保存してから 201 を返し、開始日時は UTC で保存する', async () => {
		const scheduledAt = future(90);
		const { res, body } = await create({
			scheduledAt: jst(scheduledAt),
			maxWaitSeconds: 7200,
			endCondition: { type: 'duration', durationSeconds: 3600 },
		});
		expect(res.status).toBe(201);
		expect(body).toMatchObject({
			videoId: VIDEO,
			url: `https://www.youtube.com/watch?v=${VIDEO}`,
			status: 'scheduled',
			quality: '1080p',
			maxWaitSeconds: 7200,
			endCondition: { type: 'duration', durationSeconds: 3600 },
		});
		expect(body.scheduledAt).toBe(scheduledAt.toISOString());
		expect(row(body.id)?.scheduledAt.getTime()).toBe(new Date(body.scheduledAt).getTime());
	});

	it('一覧は開始日時の昇順で返し、状態で絞り込める', async () => {
		const later = await create({ scheduledAt: jst(future(120)) });
		const sooner = await create({
			url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
			scheduledAt: jst(future(30)),
		});
		await send('DELETE', `/${later.body.id}`);
		const all = (await (await send('GET', '')).json()) as { items: ScheduleResponse[] };
		expect(all.items.map((s) => s.id)).toEqual([sooner.body.id, later.body.id]);
		const scheduled = (await (await send('GET', '?status=scheduled')).json()) as {
			items: ScheduleResponse[];
		};
		expect(scheduled.items.map((s) => s.id)).toEqual([sooner.body.id]);
		expect((await send('GET', '?status=unknown')).status).toBe(400);

		// 複数の状態と、新しい順の並び
		const desc = (await (await send('GET', '?status=scheduled,cancelled&order=desc')).json()) as {
			items: ScheduleResponse[];
		};
		expect(desc.items.map((s) => s.id)).toEqual([later.body.id, sooner.body.id]);
		const cancelled = (await (await send('GET', '?status=cancelled')).json()) as {
			items: ScheduleResponse[];
		};
		expect(cancelled.items.map((s) => s.id)).toEqual([later.body.id]);
		expect((await send('GET', '?order=random')).status).toBe(400);
	});

	it('詳細を返し、無ければ 404', async () => {
		const { body } = await create();
		expect(await (await send('GET', `/${body.id}`)).json()).toEqual(body);
		expect((await send('GET', '/missing')).status).toBe(404);
	});

	it('同じ動画の未完了の予約や未終了の録画があれば 409', async () => {
		await create();
		const other = await send('POST', '', { url: URL_INPUT, scheduledAt: jst(future(240)) });
		expect(other.status).toBe(409);
		expect(await other.json()).toMatchObject({ error: { code: 'RECORDING_CONFLICT' } });

		const res = await send('POST', '', {
			url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
			scheduledAt: jst(future(60)),
		});
		const id = ((await res.json()) as ScheduleResponse).id;
		await send('DELETE', `/${id}`);
		await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' }),
		});
		const conflict = await send('POST', '', {
			url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb',
			scheduledAt: jst(future(60)),
		});
		expect(conflict.status).toBe(409);
	});

	it('同じ要求を再送しても二重に登録せず、既存の予約を返す', async () => {
		const body = { url: URL_INPUT, scheduledAt: jst(future(60)), quality: '720p' };
		const first = await send('POST', '', body);
		const second = await send('POST', '', body);
		expect(first.status).toBe(201);
		expect(second.status).toBe(200);
		expect(((await second.json()) as ScheduleResponse).id).toBe(
			((await first.json()) as ScheduleResponse).id,
		);
		expect(t.db.select().from(schedules).all()).toHaveLength(1);
	});

	it('PATCH で未実行の予約を変更でき、同じ変更の再送でも結果は変わらない', async () => {
		const { body } = await create();
		const scheduledAt = future(180);
		const patch = { scheduledAt: jst(scheduledAt), quality: 'best', maxWaitSeconds: null };
		const first = await send('PATCH', `/${body.id}`, patch);
		expect(first.status).toBe(200);
		const updated = (await first.json()) as ScheduleResponse;
		expect(updated).toMatchObject({ quality: 'best', maxWaitSeconds: null });
		expect(updated.scheduledAt).toBe(scheduledAt.toISOString());
		const second = (await (await send('PATCH', `/${body.id}`, patch)).json()) as ScheduleResponse;
		expect({ ...second, updatedAt: '' }).toEqual({ ...updated, updatedAt: '' });
	});

	it('dispatched になった予約は変更・取消できない', async () => {
		const { body } = await create();
		t.db.update(schedules).set({ status: 'dispatched' }).where(eq(schedules.id, body.id)).run();
		const patch = await send('PATCH', `/${body.id}`, { quality: '480p' });
		expect(patch.status).toBe(409);
		expect(await patch.json()).toMatchObject({ error: { code: 'SCHEDULE_NOT_EDITABLE' } });
		expect((await send('DELETE', `/${body.id}`)).status).toBe(409);
		expect(row(body.id)?.quality).toBe('1080p');
	});

	it('DELETE で取り消し、再送しても同じ結果を返す', async () => {
		const { body } = await create();
		const first = await send('DELETE', `/${body.id}`);
		expect(first.status).toBe(200);
		expect(((await first.json()) as ScheduleResponse).status).toBe('cancelled');
		expect((await send('DELETE', `/${body.id}`)).status).toBe(200);
		expect((await send('DELETE', '/missing')).status).toBe(404);
	});

	it('複製すると同じ設定の新しい予約を作り、開始日時だけを変えられる', async () => {
		const { body } = await create({ quality: '720p', endCondition: { type: 'manual' } });
		await send('DELETE', `/${body.id}`);
		const scheduledAt = future(24 * 60);
		const res = await send('POST', `/${body.id}/duplicate`, { scheduledAt: jst(scheduledAt) });
		expect(res.status).toBe(201);
		const copy = (await res.json()) as ScheduleResponse;
		expect(copy.id).not.toBe(body.id);
		expect(copy).toMatchObject({
			status: 'scheduled',
			quality: '720p',
			endCondition: { type: 'manual' },
			videoId: VIDEO,
		});
		// 元の予約が未実行のまま残っている場合は 409
		const conflict = await send('POST', `/${copy.id}/duplicate`, {
			scheduledAt: jst(future(48 * 60)),
		});
		expect(conflict.status).toBe(409);
	});

	it('過去の開始日時や、開始より前の終了時刻は 400', async () => {
		expect((await send('POST', '', { url: URL_INPUT, scheduledAt: jst(future(-10)) })).status).toBe(
			400,
		);
		const res = await send('POST', '', {
			url: URL_INPUT,
			scheduledAt: jst(future(60)),
			endCondition: { type: 'end_at', endAt: jst(future(30)) },
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: { code: 'INVALID_END_CONDITION' } });
		expect(
			(await send('POST', '', { url: URL_INPUT, scheduledAt: '2026-12-20 18:00' })).status,
		).toBe(400);
		expect((await send('PATCH', '/x', { unknown: 1 })).status).toBe(400);
		expect(t.db.select().from(recordings).all()).toHaveLength(0);
	});

	it('未実行の予約を本文なしで複製すると、複製元を返さずに 409', async () => {
		const { body } = await create();
		const res = await send('POST', `/${body.id}/duplicate`);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: { code: 'RECORDING_CONFLICT', details: { scheduleId: body.id } },
		});
		expect(t.db.select().from(schedules).all()).toHaveLength(1);
	});

	it('終了時刻指定の予約を複製すると、開始日時を動かした分だけ終了時刻も動かす', async () => {
		const start = future(60);
		const { body } = await create({
			scheduledAt: jst(start),
			endCondition: { type: 'end_at', endAt: jst(new Date(start.getTime() + 90 * 60_000)) },
		});
		await send('DELETE', `/${body.id}`);
		const nextStart = new Date(start.getTime() + 24 * 60 * 60_000);
		const res = await send('POST', `/${body.id}/duplicate`, { scheduledAt: jst(nextStart) });
		expect(res.status).toBe(201);
		expect(((await res.json()) as ScheduleResponse).endCondition).toEqual({
			type: 'end_at',
			endAt: new Date(nextStart.getTime() + 90 * 60_000).toISOString(),
		});
	});

	it('再送が届く前に実行が始まっていても、登録済みの予約を返す', async () => {
		const body = { url: URL_INPUT, scheduledAt: jst(future(60)) };
		const first = (await (await send('POST', '', body)).json()) as ScheduleResponse;
		t.db.update(schedules).set({ status: 'dispatched' }).where(eq(schedules.id, first.id)).run();
		const again = await send('POST', '', body);
		expect(again.status).toBe(200);
		expect(((await again.json()) as ScheduleResponse).id).toBe(first.id);
	});

	it('作成時の maxWaitSeconds に null を指定できる', async () => {
		const { res, body } = await create({ maxWaitSeconds: null });
		expect(res.status).toBe(201);
		expect(body.maxWaitSeconds).toBeNull();
	});

	it('未認証は 401', async () => {
		const res = await app.request('/api/v1/schedules', { headers: {} });
		expect(res.status).toBe(401);
	});
});

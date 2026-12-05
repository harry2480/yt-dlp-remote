import {
	createScheduleRequestSchema,
	duplicateScheduleRequestSchema,
	SCHEDULE_STATUSES,
	type ScheduleListResponse,
	type ServerEvent,
	updateScheduleRequestSchema,
} from '@app/shared';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppDatabase } from '../database/client';
import type { RequestIdVariables } from '../middleware/request-id';
import {
	cancelSchedule,
	createSchedule,
	duplicateSchedule,
	getSchedule,
	listSchedules,
	type ScheduleError,
	toScheduleResponse,
	updateSchedule,
} from '../services/schedule-service';
import { errorResponse } from './errors';

type ScheduleRoutesDeps = {
	db: AppDatabase;
	/** 予約の変化を SSE へ流す（§14） */
	publish?: (event: ServerEvent) => void;
};

type ScheduleRow = Parameters<typeof toScheduleResponse>[0];

/** GET /schedules の検索条件。status はカンマ区切りで複数指定できる */
const listQuerySchema = z.object({
	status: z
		.string()
		.transform((value) => value.split(',').filter((s) => s !== ''))
		.pipe(z.array(z.enum(SCHEDULE_STATUSES)).max(SCHEDULE_STATUSES.length))
		.optional(),
	order: z.enum(['asc', 'desc']).default('asc'),
	limit: z.coerce.number().int().min(1).max(500).default(100),
	offset: z.coerce.number().int().min(0).default(0),
});

type AppContext = Context<{ Variables: RequestIdVariables }>;

function scheduleErrorResponse(c: AppContext, error: ScheduleError) {
	switch (error.code) {
		case 'invalid_url':
			return errorResponse(c, 400, 'INVALID_YOUTUBE_URL', '対応していない YouTube URL です', {
				reason: error.detail,
			});
		case 'scheduled_in_past':
			return errorResponse(c, 400, 'SCHEDULE_IN_PAST', '録画開始日時が過去になっています');
		case 'end_before_start':
			return errorResponse(
				c,
				400,
				'INVALID_END_CONDITION',
				'終了時刻は録画開始日時より後にしてください',
			);
		case 'conflict':
			return errorResponse(
				c,
				409,
				'RECORDING_CONFLICT',
				'同じ動画の録画または予約が既に登録されています',
				{ scheduleId: error.scheduleId, recordingId: error.recordingId },
			);
		case 'not_found':
			return errorResponse(c, 404, 'SCHEDULE_NOT_FOUND', '予約が見つかりません');
		case 'not_editable':
			return errorResponse(
				c,
				409,
				'SCHEDULE_NOT_EDITABLE',
				'実行を開始した予約は変更・取消できません。録画の停止で操作してください',
				{ status: error.status },
			);
	}
}

async function readJson(c: AppContext): Promise<unknown> {
	const text = await c.req.text();
	if (text.trim() === '') return {};
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** 予約 API（§11.4）。SQLite への保存が完了してから応答する（§11.7、§12.9） */
export function createScheduleRoutes(deps: ScheduleRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();
	function publish(
		type: 'schedule.created' | 'schedule.updated' | 'schedule.cancelled',
		schedule: ScheduleRow,
	) {
		deps.publish?.({ type, data: { scheduleId: schedule.id, status: schedule.status } });
	}

	app.get('/', (c) => {
		const query = listQuerySchema.safeParse(c.req.query());
		if (!query.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'検索条件が正しくありません',
				query.error.issues,
			);
		}
		const items = listSchedules({ db: deps.db }, query.data).map(toScheduleResponse);
		return c.json<ScheduleListResponse>({ items });
	});

	app.post('/', async (c) => {
		const parsed = createScheduleRequestSchema.safeParse(await readJson(c));
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}
		const result = createSchedule({ db: deps.db }, parsed.data);
		if (!result.ok) return scheduleErrorResponse(c, result.error);
		if (!result.replayed) {
			c.get('logger')
				.child({ category: 'scheduler', scheduleId: result.schedule.id })
				.info('予約を登録しました');
			publish('schedule.created', result.schedule);
		}
		// 同じ要求の再送には、既存の予約を 200 で返す
		return c.json(toScheduleResponse(result.schedule), result.replayed ? 200 : 201);
	});

	app.get('/:id', (c) => {
		const schedule = getSchedule({ db: deps.db }, c.req.param('id'));
		if (!schedule) return scheduleErrorResponse(c, { code: 'not_found' });
		return c.json(toScheduleResponse(schedule));
	});

	app.patch('/:id', async (c) => {
		const parsed = updateScheduleRequestSchema.safeParse(await readJson(c));
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}
		const result = updateSchedule({ db: deps.db }, c.req.param('id'), parsed.data);
		if (!result.ok) return scheduleErrorResponse(c, result.error);
		publish('schedule.updated', result.schedule);
		return c.json(toScheduleResponse(result.schedule));
	});

	app.delete('/:id', (c) => {
		const result = cancelSchedule({ db: deps.db }, c.req.param('id'));
		if (!result.ok) return scheduleErrorResponse(c, result.error);
		publish('schedule.cancelled', result.schedule);
		return c.json(toScheduleResponse(result.schedule));
	});

	app.post('/:id/duplicate', async (c) => {
		const parsed = duplicateScheduleRequestSchema.safeParse(await readJson(c));
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}
		const result = duplicateSchedule({ db: deps.db }, c.req.param('id'), parsed.data);
		if (!result.ok) return scheduleErrorResponse(c, result.error);
		if (!result.replayed) {
			c.get('logger')
				.child({ category: 'scheduler', scheduleId: result.schedule.id })
				.info({ sourceScheduleId: c.req.param('id') }, '予約を複製しました');
			publish('schedule.created', result.schedule);
		}
		return c.json(toScheduleResponse(result.schedule), result.replayed ? 200 : 201);
	});

	return app;
}

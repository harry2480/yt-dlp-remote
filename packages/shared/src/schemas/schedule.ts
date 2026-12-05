import { z } from 'zod';
import { DEFAULT_RECORDING_QUALITY, RECORDING_QUALITIES } from '../constants/recording';
import type { SCHEDULE_STATUSES } from '../constants/status';
import { endConditionSchema } from './recording';

const MAX_WAIT_SECONDS = 24 * 60 * 60;

/** POST /api/v1/schedules のリクエスト（§11.7、FR-002） */
export const createScheduleRequestSchema = z.object({
	url: z.string().trim().min(1).max(2048),
	/** 録画開始日時。タイムゾーン付きで受け取り、UTC で保存する */
	scheduledAt: z.iso.datetime({ offset: true }),
	quality: z.enum(RECORDING_QUALITIES).default(DEFAULT_RECORDING_QUALITY),
	liveFromStart: z.boolean().default(true),
	waitForLive: z.boolean().default(true),
	maxWaitSeconds: z.number().int().positive().max(MAX_WAIT_SECONDS).nullable().optional(),
	endCondition: endConditionSchema.default({ type: 'stream_end' }),
	notificationEnabled: z.boolean().default(false),
});

export type CreateScheduleRequest = z.infer<typeof createScheduleRequestSchema>;

/**
 * PATCH /api/v1/schedules/:id のリクエスト。URL（動画）は変えられない。
 * 未実行（scheduled）の予約だけを変更できる（FR-003、FR-010）
 */
export const updateScheduleRequestSchema = z
	.object({
		scheduledAt: z.iso.datetime({ offset: true }),
		quality: z.enum(RECORDING_QUALITIES),
		liveFromStart: z.boolean(),
		waitForLive: z.boolean(),
		maxWaitSeconds: z.number().int().positive().max(MAX_WAIT_SECONDS).nullable(),
		endCondition: endConditionSchema,
		notificationEnabled: z.boolean(),
	})
	.partial()
	.strict()
	.refine((value) => Object.keys(value).length > 0, { message: '変更する項目がありません' });

export type UpdateScheduleRequest = z.infer<typeof updateScheduleRequestSchema>;

/** POST /api/v1/schedules/:id/duplicate のリクエスト。開始日時だけを変えて複製できる */
export const duplicateScheduleRequestSchema = z
	.object({ scheduledAt: z.iso.datetime({ offset: true }) })
	.partial()
	.strict();

/** 予約の応答 */
export type ScheduleResponse = {
	id: string;
	videoId: string;
	url: string;
	/** UTC の ISO 8601 */
	scheduledAt: string;
	status: (typeof SCHEDULE_STATUSES)[number];
	quality: (typeof RECORDING_QUALITIES)[number];
	liveFromStart: boolean;
	waitForLive: boolean;
	maxWaitSeconds: number | null;
	endCondition: z.infer<typeof endConditionSchema>;
	notificationEnabled: boolean;
	createdAt: string;
	updatedAt: string;
};

/** GET /api/v1/schedules の応答 */
export type ScheduleListResponse = { items: ScheduleResponse[] };

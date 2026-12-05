import { z } from 'zod';
import { DEFAULT_RECORDING_QUALITY, RECORDING_QUALITIES } from '../constants/recording';
import { RECORDING_STATUSES } from '../constants/status';

/** 録画時間・待機時間の上限（max_recording_duration 24 時間、§19） */
const MAX_DURATION_SECONDS = 24 * 60 * 60;

/** 録画終了条件（FR-004） */
export const endConditionSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('stream_end') }),
	z.object({ type: z.literal('end_at'), endAt: z.iso.datetime({ offset: true }) }),
	z.object({
		type: z.literal('duration'),
		durationSeconds: z.number().int().positive().max(MAX_DURATION_SECONDS),
	}),
	z.object({ type: z.literal('manual') }),
]);

/** POST /api/v1/recordings のリクエスト（§11.6） */
export const createRecordingRequestSchema = z.object({
	url: z.string().trim().min(1).max(2048),
	quality: z.enum(RECORDING_QUALITIES).default(DEFAULT_RECORDING_QUALITY),
	liveFromStart: z.boolean().default(true),
	waitForLive: z.boolean().default(true),
	maxWaitSeconds: z.number().int().positive().max(MAX_DURATION_SECONDS).optional(),
	endCondition: endConditionSchema.default({ type: 'stream_end' }),
	notificationEnabled: z.boolean().default(false),
});

export type CreateRecordingRequest = z.infer<typeof createRecordingRequestSchema>;

/** POST /api/v1/recordings の 202 レスポンス */
export const createRecordingResponseSchema = z.object({
	id: z.string(),
	status: z.enum(RECORDING_STATUSES),
});

export type CreateRecordingResponse = z.infer<typeof createRecordingResponseSchema>;

/** 構造化エラーレスポンス（§11.1） */
export type ApiErrorResponse = {
	error: { code: string; message: string; details?: unknown };
};

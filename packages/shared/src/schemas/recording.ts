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

/** PATCH /api/v1/recordings/:id のリクエスト。変えられるのは保護（§8.5）だけ */
export const updateRecordingRequestSchema = z.object({ protected: z.boolean() }).strict();

export type UpdateRecordingRequest = z.infer<typeof updateRecordingRequestSchema>;

/** 構造化エラーレスポンス（§11.1） */
export type ApiErrorResponse = {
	error: { code: string; message: string; details?: unknown };
};

/** 録画ファイルの応答。サーバー上の絶対パスは返さず、ファイル名と置き場所だけを返す（§15.7） */
export type RecordingFileResponse = {
	id: string;
	attemptId: string | null;
	fileName: string;
	/** 保存先ルートからのディレクトリ（recordings / partial など）。ルート外なら null */
	directory: string | null;
	fileType: string;
	containerFormat: string | null;
	fileSize: number | null;
	durationSeconds: number | null;
	verificationStatus: string;
	availabilityStatus: string;
	/** ブラウザでそのまま再生できる形式か（直接配信する。トランスコードはしない） */
	playable: boolean;
	createdAt: string;
	updatedAt: string;
};

/** 録画の応答（一覧・詳細） */
export type RecordingResponse = {
	id: string;
	scheduleId: string | null;
	videoId: string;
	url: string;
	title: string | null;
	channelName: string | null;
	thumbnailUrl: string | null;
	status: (typeof RECORDING_STATUSES)[number];
	quality: (typeof RECORDING_QUALITIES)[number];
	actualQuality: string | null;
	liveFromStart: boolean;
	waitForLive: boolean;
	maxWaitSeconds: number | null;
	endCondition: z.infer<typeof endConditionSchema>;
	notificationEnabled: boolean;
	stopReason: string | null;
	retryCount: number;
	errorCode: string | null;
	errorMessage: string | null;
	/** 保護（自動削除の対象外にする、§8.5） */
	protected: boolean;
	/** 削除していないファイルの合計サイズ（バイト） */
	totalFileSize: number;
	/** 以下の日時はすべて UTC の ISO 8601 */
	requestedAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	createdAt: string;
	updatedAt: string;
};

/** GET /api/v1/recordings/:id の応答 */
export type RecordingDetailResponse = RecordingResponse & { files: RecordingFileResponse[] };

/** GET /api/v1/recordings の応答 */
export type RecordingListResponse = { items: RecordingResponse[]; total: number };

/** GET /api/v1/recordings/:id/logs の応答 */
export type RecordingLogsResponse = {
	attempts: {
		id: string;
		attemptNumber: number;
		status: string;
		startedAt: string | null;
		finishedAt: string | null;
		exitCode: number | null;
		exitSignal: string | null;
		errorMessage: string | null;
	}[];
	events: {
		id: string;
		eventType: string;
		severity: string;
		payload: unknown;
		createdAt: string;
	}[];
};

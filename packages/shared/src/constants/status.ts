/** 予約ステータス（要件定義 §10.1） */
export const SCHEDULE_STATUSES = [
	'scheduled',
	'dispatched',
	'cancelled',
	'missed',
	'failed',
] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

/** 録画ステータス（要件定義 §10.2） */
export const RECORDING_STATUSES = [
	'queued',
	'waiting',
	'starting',
	'recording',
	'retrying',
	'stopping',
	'processing',
	'completed',
	'partial',
	'failed',
	'interrupted',
	'cancelled',
	'missed',
] as const;
export type RecordingStatus = (typeof RECORDING_STATUSES)[number];

/** 未終了の録画ステータス（queued〜processing。§9.11 の重複防止の対象） */
export const ACTIVE_RECORDING_STATUSES = [
	'queued',
	'waiting',
	'starting',
	'recording',
	'retrying',
	'stopping',
	'processing',
] as const satisfies readonly RecordingStatus[];

/** 停止理由（要件定義 §10.4） */
export const STOP_REASONS = [
	'stream_ended',
	'user_requested',
	'scheduled_end',
	'duration_limit',
	'maximum_duration',
	'disk_full',
	'network_error',
	'process_error',
	'host_shutdown',
	'unknown',
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

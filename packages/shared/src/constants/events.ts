import type { RecordingStatus, ScheduleStatus } from './status';

/** SSE で配信するイベント種別（要件定義 §14.1） */
export const SERVER_EVENT_TYPES = [
	'recording.created',
	'recording.started',
	'recording.progress',
	'recording.stopping',
	'recording.completed',
	'recording.failed',
	'recording.retrying',
	'recording.updated',
	'schedule.created',
	'schedule.updated',
	'schedule.cancelled',
	'schedule.dispatched',
	'system.storage_warning',
	'system.status',
] as const;
export type ServerEventType = (typeof SERVER_EVENT_TYPES)[number];

/**
 * 録画のステータスの変化を伝えるイベント。recording.updated はステータスを変えずに、
 * 録画の情報（録画開始時に取得したタイトルなど）が変わったことを伝える
 */
export type RecordingStateEventType = Exclude<
	Extract<ServerEventType, `recording.${string}`>,
	'recording.progress'
>;
type ScheduleEventType = Extract<ServerEventType, `schedule.${string}`>;

/**
 * SSE のイベント。状態の変化を知らせるだけで、詳細は API から取り直す（§14.2）。
 * 状態の変化を伝えるイベントには、変化後のステータスを含める
 */
export type ServerEvent =
	| { type: RecordingStateEventType; data: { recordingId: string; status: RecordingStatus } }
	| { type: 'recording.progress'; data: { recordingId: string; message: string } }
	| { type: ScheduleEventType; data: { scheduleId: string; status: ScheduleStatus } }
	| {
			type: 'system.storage_warning';
			/** requiredBytes は最低空き容量に結合の作業領域を加えた、新しい録画に必要な空き容量 */
			data: { freeBytes: number; minimumFreeBytes: number; requiredBytes: number };
	  }
	| { type: 'system.status'; data: { serverTime: string } };

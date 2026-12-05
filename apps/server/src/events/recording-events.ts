import type { RecordingStateEventType, RecordingStatus, ServerEvent } from '@app/shared';

/**
 * 録画のステータスの変化を SSE のイベントにする（要件定義 §14.1）。
 * - recording.completed：エラーなく終わった（completed、partial、cancelled）
 * - recording.failed：失敗・中断・期限切れで終わった（failed、interrupted、missed）
 * どちらも data.status に確定したステータスを含めるので、画面はそれで見分ける。
 * §14.1 に種別の無い途中の状態（waiting、starting、processing）は通知しない。
 */
const EVENT_TYPE_BY_STATUS: Partial<Record<RecordingStatus, RecordingStateEventType>> = {
	queued: 'recording.created',
	recording: 'recording.started',
	stopping: 'recording.stopping',
	retrying: 'recording.retrying',
	completed: 'recording.completed',
	partial: 'recording.completed',
	cancelled: 'recording.completed',
	failed: 'recording.failed',
	interrupted: 'recording.failed',
	missed: 'recording.failed',
};

export function recordingStatusEvent(
	recordingId: string,
	status: RecordingStatus,
): ServerEvent | null {
	const type = EVENT_TYPE_BY_STATUS[status];
	return type ? { type, data: { recordingId, status } } : null;
}

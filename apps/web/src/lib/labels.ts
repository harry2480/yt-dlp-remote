import type { RecordingStatus } from '@app/shared';

/** 録画ステータスの表示名（要件定義 §10.2） */
export const RECORDING_STATUS_LABELS: Record<RecordingStatus, string> = {
	queued: '実行待ち',
	waiting: '配信開始待ち',
	starting: '起動準備中',
	recording: '録画中',
	retrying: '再試行待ち',
	stopping: '停止処理中',
	processing: 'ファイル処理中',
	completed: '正常完了',
	partial: '部分成功',
	failed: '録画失敗',
	interrupted: '中断',
	cancelled: '取消',
	missed: '期限超過',
};

/** スリープ防止モードの表示名（要件定義 §16.2） */
export const SLEEP_PREVENTION_LABELS: Record<string, string> = {
	never: '通常（macOS の電源設定に従う）',
	recording_only: '録画中のみ',
	scheduled_or_recording: '予約・録画中',
	always: '常時',
};

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** バイト数を 1024 単位で表示する。例: 1536 → 1.5 KB */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return '-';
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const digits = unit === 0 || value >= 100 ? 0 : 1;
	return `${value.toFixed(digits)} ${BYTE_UNITS[unit]}`;
}

/** 停止理由の表示名（要件定義 §10.4） */
export const STOP_REASON_LABELS: Record<string, string> = {
	stream_ended: '配信終了',
	user_requested: '手動で停止',
	scheduled_end: '終了日時に到達',
	duration_limit: '録画時間に到達',
	maximum_duration: '最大録画時間に到達',
	disk_full: '空き容量の不足',
	network_error: '通信エラー',
	process_error: '録画処理のエラー',
	host_shutdown: 'Mac の停止',
	unknown: '不明',
};

/** ファイルの状態の表示名（要件定義 §8.6） */
export const FILE_AVAILABILITY_LABELS: Record<string, string> = {
	available: 'あり',
	missing: '見つかりません',
	deleted: '削除済み',
};

/** 秒数を「1時間23分」のように表示する */
export function formatDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return '-';
	const total = Math.floor(seconds);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	if (hours > 0) return `${hours}時間${minutes}分`;
	if (minutes > 0) return `${minutes}分${total % 60}秒`;
	return `${total}秒`;
}

/** 録画の開始から終了までの秒数。どちらかが無ければ null */
export function recordingDurationSeconds(recording: {
	startedAt: string | null;
	finishedAt: string | null;
}): number | null {
	if (!recording.startedAt || !recording.finishedAt) return null;
	const seconds = (Date.parse(recording.finishedAt) - Date.parse(recording.startedAt)) / 1000;
	return seconds >= 0 ? seconds : null;
}

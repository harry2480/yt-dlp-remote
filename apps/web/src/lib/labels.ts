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

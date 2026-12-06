import type { QueryKey } from '@tanstack/react-query';

/**
 * SSE のイベントを受けて取り直す情報（要件定義 §14、api.md §6）。
 * イベントは変化を知らせるだけなので、詳細は API から取り直す。
 */

export const RECORDINGS_KEY = ['recordings'] as const;
export const SCHEDULES_KEY = ['schedules'] as const;
/** システム情報（未終了の録画数など）。依存ツールの情報は含めない */
export const SYSTEM_KEY = ['system', 'info'] as const;
export const STORAGE_KEY = ['system', 'storage'] as const;
/** 依存ツールの情報。録画の開始・終了で、更新してよいか（updateAllowed）が変わる */
export const DEPENDENCIES_KEY = ['system', 'dependencies'] as const;
export const PROGRESS_KEY = ['recording-progress'] as const;

type EventEffect = {
	invalidate: QueryKey[];
	/** 録画の進捗行。null は進捗の表示を消す */
	progress?: { recordingId: string; message: string | null };
};

function stringField(data: unknown, key: string): string | null {
	if (typeof data !== 'object' || data === null) return null;
	const value = (data as Record<string, unknown>)[key];
	return typeof value === 'string' ? value : null;
}

export function eventEffect(type: string, data: unknown): EventEffect {
	if (type === 'recording.progress') {
		const recordingId = stringField(data, 'recordingId');
		const message = stringField(data, 'message');
		return recordingId && message !== null
			? { invalidate: [], progress: { recordingId, message } }
			: { invalidate: [] };
	}
	// タイトルなど録画の情報だけが変わった。ステータスは変わらないので、録画の一覧・詳細だけを取り直す
	if (type === 'recording.updated') return { invalidate: [RECORDINGS_KEY] };
	if (type.startsWith('recording.')) {
		const recordingId = stringField(data, 'recordingId');
		const ended = type === 'recording.completed' || type === 'recording.failed';
		return {
			invalidate: [RECORDINGS_KEY, SYSTEM_KEY, DEPENDENCIES_KEY],
			...(ended && recordingId ? { progress: { recordingId, message: null } } : {}),
		};
	}
	if (type.startsWith('schedule.')) return { invalidate: [SCHEDULES_KEY] };
	if (type === 'system.storage_warning') return { invalidate: [STORAGE_KEY] };
	// スリープ防止の状態が変わったとき（接続直後にも届く）
	if (type === 'system.status') return { invalidate: [SYSTEM_KEY] };
	return { invalidate: [] };
}

import type { EndConditionType } from '../database/schema';

/**
 * 録画の終了時刻の決定（要件定義 FR-004）。
 * - 終了時刻指定（end_at）：指定日時に停止する。配信開始が遅れても終了時刻は変えない
 * - 録画時間指定（duration）：実際の録画開始から指定時間後に停止する
 * - 配信終了まで・手動停止：終了時刻を持たない（最大録画時間だけが上限になる）
 */
export function resolveEndDeadline(input: {
	endType: EndConditionType;
	endAt: Date | null;
	durationSeconds: number | null;
	/** 実際に録画を開始した日時。未開始なら null */
	recordingStartedAt: Date | null;
}): Date | null {
	switch (input.endType) {
		case 'end_at':
			return input.endAt;
		case 'duration':
			if (!input.recordingStartedAt || input.durationSeconds === null) return null;
			return new Date(input.recordingStartedAt.getTime() + input.durationSeconds * 1_000);
		case 'stream_end':
		case 'manual':
			return null;
	}
}

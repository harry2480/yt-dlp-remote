import type { StopReason } from '@app/shared';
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

/** 終了条件・最大録画時間によって録画を止める時刻と、そのときの停止理由 */
export type StopDeadline = {
	at: Date;
	reason: Extract<StopReason, 'scheduled_end' | 'duration_limit' | 'maximum_duration'>;
};

/**
 * 録画を止める時刻を決める（FR-004、§10.4、§19 max_recording_duration）。
 * 終了条件の時刻と、実際の録画開始から最大録画時間が経った時刻のうち早い方を返す。
 * 同時刻なら、停止理由の優先順位（stop-reason.ts）に合わせて maximum_duration を優先する。
 * 配信終了まで・手動停止で、録画も始まっていなければ null（止める時刻が無い）。
 */
export function resolveStopDeadline(input: {
	endType: EndConditionType;
	endAt: Date | null;
	durationSeconds: number | null;
	recordingStartedAt: Date | null;
	maxRecordingDurationMs: number;
}): StopDeadline | null {
	const candidates: StopDeadline[] = [];
	if (input.recordingStartedAt) {
		candidates.push({
			at: new Date(input.recordingStartedAt.getTime() + input.maxRecordingDurationMs),
			reason: 'maximum_duration',
		});
	}
	const end = resolveEndDeadline(input);
	if (end) {
		candidates.push({
			at: end,
			reason: input.endType === 'duration' ? 'duration_limit' : 'scheduled_end',
		});
	}
	let earliest: StopDeadline | null = null;
	for (const candidate of candidates) {
		if (!earliest || candidate.at.getTime() < earliest.at.getTime()) earliest = candidate;
	}
	return earliest;
}

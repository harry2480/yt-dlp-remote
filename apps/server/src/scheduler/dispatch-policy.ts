/**
 * 予約を実行するかどうかの判定（要件定義 §6.1〜6.4）。純粋な関数にして、時計を注入してテストする。
 * - 開始日時の前：まだ実行しない
 * - 終了時刻を過ぎた：実行しない（missed）
 * - 開始日時から許容時間（missed_schedule_grace、既定 30 分）以内：実行する（遅延実行を含む）
 * - 許容時間を超えた：実行しない（missed）
 * 判定はサーバー時刻を基準にする（§6.5）。
 */

type ScheduleTiming = {
	scheduledAt: Date;
	endType: string;
	endAt: Date | null;
};

type DispatchDecision =
	| { action: 'wait' }
	| { action: 'dispatch'; delayMs: number }
	| { action: 'miss'; reason: 'grace_exceeded' | 'end_passed' };

export const DEFAULT_MISSED_SCHEDULE_GRACE_MS = 30 * 60_000;

export function decideDispatch(
	schedule: ScheduleTiming,
	now: Date,
	missedGraceMs: number = DEFAULT_MISSED_SCHEDULE_GRACE_MS,
): DispatchDecision {
	const delayMs = now.getTime() - schedule.scheduledAt.getTime();
	if (delayMs < 0) return { action: 'wait' };
	if (
		schedule.endType === 'end_at' &&
		schedule.endAt &&
		schedule.endAt.getTime() <= now.getTime()
	) {
		return { action: 'miss', reason: 'end_passed' };
	}
	if (delayMs > missedGraceMs) return { action: 'miss', reason: 'grace_exceeded' };
	return { action: 'dispatch', delayMs };
}

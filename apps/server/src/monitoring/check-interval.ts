/**
 * チャンネルを確認する間隔（要件定義 FR-014）。
 * 基本の間隔は設定の channel_check_interval。エラーが続くチャンネルは、連続エラー 1 回ごとに間隔を 2 倍にし、
 * 60 分を上限とする。確認に成功すれば連続エラー数が 0 に戻り、基本の間隔に戻る。
 */

/** エラー時に延ばす間隔の上限（60 分） */
export const MAX_CHANNEL_CHECK_INTERVAL_MS = 60 * 60_000;

/** 2 のべき乗が大きくなりすぎないよう、計算に使う連続エラー数の上限（2^20 倍なら必ず上限に達する） */
const MAX_BACKOFF_EXPONENT = 20;

/** 連続エラー数に応じた確認の間隔（ミリ秒） */
export function channelCheckIntervalMs(baseIntervalMs: number, consecutiveErrors: number): number {
	const exponent = Math.min(Math.max(0, Math.floor(consecutiveErrors)), MAX_BACKOFF_EXPONENT);
	return Math.min(
		baseIntervalMs * 2 ** exponent,
		Math.max(baseIntervalMs, MAX_CHANNEL_CHECK_INTERVAL_MS),
	);
}

/** チャンネルを確認する時期になったか。一度も確認していなければすぐに確認する */
export function isChannelCheckDue(
	channel: { lastCheckedAt: Date | null; consecutiveErrors: number },
	baseIntervalMs: number,
	now: Date,
): boolean {
	if (!channel.lastCheckedAt) return true;
	const elapsed = now.getTime() - channel.lastCheckedAt.getTime();
	// 時計が戻った（最終確認が未来）場合も、間隔を空けずに確認し続けないよう経過時間として扱う
	return Math.abs(elapsed) >= channelCheckIntervalMs(baseIntervalMs, channel.consecutiveErrors);
}

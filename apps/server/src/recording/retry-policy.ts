import type { StopReason } from '@app/shared';

/**
 * アプリ側のリトライ判定（要件定義 §7.5、§17.5、§19）。
 * 一時的なネットワーク障害と yt-dlp の異常終了を対象とし、指数バックオフで待機時間を決める。
 *
 * 回数の数え方：retryCount は「実施済みのリトライ回数」（recordings.retry_count）。
 * 判定してからリトライする時点で 1 増やす。maxAttempts=3 なら初回を含めて最大 4 回試行する
 * （recording_attempts.attempt_number は 1〜4）。
 */

type RetryPolicy = {
	/** retry_max_attempts */
	maxAttempts: number;
	/** retry_initial_delay（ミリ秒） */
	initialDelayMs: number;
	/** retry_max_delay（ミリ秒） */
	maxDelayMs: number;
};

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
	maxAttempts: 3,
	initialDelayMs: 10_000,
	maxDelayMs: 120_000,
};

type RetryInput = {
	/** これまでに行ったリトライ回数（recordings.retry_count） */
	retryCount: number;
	stopReason: StopReason;
	/** 利用者の停止要求がある（手動停止済み） */
	userRequestedStop: boolean;
	/** 終了時刻・録画時間指定・最大録画時間のうち最も早い期限（UNIX ミリ秒）。無ければ省略 */
	deadlineAt?: number;
	/** 判定時刻（UNIX ミリ秒）。deadlineAt を指定した場合は必須 */
	now?: number;
};

type RetryDecision = { retry: true; delayMs: number } | { retry: false };

/** 自動リトライの対象になる停止理由 */
const RETRYABLE_REASONS: readonly StopReason[] = ['network_error', 'process_error'];

/** retryCount 回目までリトライした後、次のリトライまでの待機時間 */
export function retryDelayMs(
	retryCount: number,
	policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): number {
	const delay = policy.initialDelayMs * 2 ** retryCount;
	return Math.min(delay, policy.maxDelayMs);
}

export function decideRetry(
	input: RetryInput,
	policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): RetryDecision {
	if (input.userRequestedStop || input.stopReason === 'user_requested') {
		return { retry: false };
	}
	if (!RETRYABLE_REASONS.includes(input.stopReason)) {
		return { retry: false };
	}
	if (!Number.isInteger(input.retryCount) || input.retryCount < 0) {
		throw new RangeError(`リトライ回数が不正です: ${input.retryCount}`);
	}
	if (input.retryCount >= policy.maxAttempts) {
		return { retry: false };
	}
	const delayMs = retryDelayMs(input.retryCount, policy);
	if (input.deadlineAt !== undefined) {
		if (input.now === undefined) {
			throw new Error('deadlineAt を指定する場合は now も指定してください');
		}
		// 再開する時点で終了期限を過ぎているなら再起動しない（§6.4 と同じ考え方）
		if (input.now + delayMs >= input.deadlineAt) {
			return { retry: false };
		}
	}
	return { retry: true, delayMs };
}

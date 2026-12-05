import type { StopReason } from '@app/shared';

/**
 * アプリ側のリトライ判定（要件定義 §7.5、§19）。
 * 一時的なネットワーク障害だけを対象とし、指数バックオフで待機時間を決める。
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
};

type RetryDecision = { retry: true; delayMs: number } | { retry: false };

/** 自動リトライの対象になる停止理由 */
const RETRYABLE_REASONS: readonly StopReason[] = ['network_error'];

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
	if (input.retryCount >= policy.maxAttempts) {
		return { retry: false };
	}
	return { retry: true, delayMs: retryDelayMs(input.retryCount, policy) };
}

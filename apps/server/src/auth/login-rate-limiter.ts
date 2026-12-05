/**
 * ログイン試行回数の制限（要件定義 §15.2）。
 * 単一ユーザーのため、接続元を問わず失敗回数を合算し、一定時間内の失敗が上限に達したら受け付けない。
 * プロセス内のメモリで管理し、再起動でリセットされる。
 */

type LimiterOptions = {
	/** 期間内に許す失敗回数 */
	maxFailures?: number;
	/** 失敗を数える期間 */
	windowMs?: number;
};

export type LoginRateLimiter = {
	/** 試行してよいか。不可なら次に試行できるまでのミリ秒を返す */
	check(now?: number): { allowed: true } | { allowed: false; retryAfterMs: number };
	recordFailure(now?: number): void;
	reset(): void;
};

export function createLoginRateLimiter(options: LimiterOptions = {}): LoginRateLimiter {
	const maxFailures = options.maxFailures ?? 5;
	const windowMs = options.windowMs ?? 15 * 60 * 1_000;
	let failures: number[] = [];

	function prune(now: number) {
		failures = failures.filter((at) => now - at < windowMs);
	}

	return {
		check(now = Date.now()) {
			prune(now);
			if (failures.length < maxFailures) return { allowed: true };
			const oldest = failures[0] ?? now;
			return { allowed: false, retryAfterMs: oldest + windowMs - now };
		},
		recordFailure(now = Date.now()) {
			prune(now);
			failures.push(now);
		},
		reset() {
			failures = [];
		},
	};
}

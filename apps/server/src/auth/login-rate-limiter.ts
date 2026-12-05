/**
 * ログイン試行回数の制限（要件定義 §15.2）。
 * 単一ユーザーのため、接続元を問わず失敗回数を合算し、一定時間内の失敗が上限に達したら受け付けない。
 * 照合中の試行も上限に数え、並列に送られた要求で制限を回避できないようにする。
 * プロセス内のメモリで管理し、サーバーの再起動でリセットされる。
 */

type LimiterOptions = {
	/** 期間内に許す失敗回数 */
	maxFailures?: number;
	/** 失敗を数える期間 */
	windowMs?: number;
};

type LoginAttempt = {
	/** 照合の結果を記録して枠を返す。照合できなかった（error）場合は失敗に数えない */
	finish(result: 'success' | 'failure' | 'error', now?: number): void;
};

export type LoginRateLimiter = {
	/** 試行の枠を確保する。上限なら次に試行できるまでのミリ秒を返す */
	begin(
		now?: number,
	): ({ allowed: true } & LoginAttempt) | { allowed: false; retryAfterMs: number };
};

export function createLoginRateLimiter(options: LimiterOptions = {}): LoginRateLimiter {
	const maxFailures = options.maxFailures ?? 5;
	const windowMs = options.windowMs ?? 15 * 60 * 1_000;
	let failures: number[] = [];
	let inFlight = 0;

	function prune(now: number) {
		failures = failures.filter((at) => now - at < windowMs);
	}

	return {
		begin(now = Date.now()) {
			prune(now);
			if (failures.length + inFlight >= maxFailures) {
				// 照合中の試行で埋まっている場合は、その結果が出るまで少し待たせる
				const oldest = failures[0];
				const retryAfterMs =
					oldest === undefined ? 1_000 : Math.max(oldest + windowMs - now, 1_000);
				return { allowed: false, retryAfterMs };
			}
			inFlight++;
			let finished = false;
			return {
				allowed: true,
				finish(result, finishedAt = Date.now()) {
					if (finished) return;
					finished = true;
					inFlight--;
					if (result === 'success') failures = [];
					else if (result === 'failure') {
						prune(finishedAt);
						failures.push(finishedAt);
					}
				},
			};
		},
	};
}

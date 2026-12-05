import { describe, expect, it } from 'vitest';
import { createLoginRateLimiter } from './login-rate-limiter';

describe('createLoginRateLimiter', () => {
	it('期間内の失敗が上限に達すると拒否し、期間が過ぎれば再び許可する', () => {
		const limiter = createLoginRateLimiter({ maxFailures: 2, windowMs: 1_000 });
		limiter.recordFailure(0);
		expect(limiter.check(100)).toEqual({ allowed: true });
		limiter.recordFailure(200);
		expect(limiter.check(300)).toEqual({ allowed: false, retryAfterMs: 700 });
		expect(limiter.check(1_000)).toEqual({ allowed: true });
	});

	it('reset で失敗回数を消す', () => {
		const limiter = createLoginRateLimiter({ maxFailures: 1, windowMs: 1_000 });
		limiter.recordFailure(0);
		limiter.reset();
		expect(limiter.check(1)).toEqual({ allowed: true });
	});
});

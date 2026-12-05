import { describe, expect, it } from 'vitest';
import { createLoginRateLimiter } from './login-rate-limiter';

function fail(limiter: ReturnType<typeof createLoginRateLimiter>, at: number) {
	const attempt = limiter.begin(at);
	if (!attempt.allowed) throw new Error('拒否されました');
	attempt.finish('failure', at);
}

describe('createLoginRateLimiter', () => {
	it('期間内の失敗が上限に達すると拒否し、期間が過ぎれば再び許可する', () => {
		const limiter = createLoginRateLimiter({ maxFailures: 2, windowMs: 2_000 });
		fail(limiter, 0);
		expect(limiter.begin(100).allowed).toBe(true);
		const limiter2 = createLoginRateLimiter({ maxFailures: 2, windowMs: 2_000 });
		fail(limiter2, 0);
		fail(limiter2, 200);
		expect(limiter2.begin(300)).toEqual({ allowed: false, retryAfterMs: 1_700 });
		expect(limiter2.begin(2_000).allowed).toBe(true);
	});

	it('照合中の試行も上限に数える', () => {
		const limiter = createLoginRateLimiter({ maxFailures: 2, windowMs: 1_000 });
		const first = limiter.begin(0);
		const second = limiter.begin(0);
		expect(first.allowed && second.allowed).toBe(true);
		expect(limiter.begin(0).allowed).toBe(false);
		if (first.allowed) first.finish('error', 0);
		expect(limiter.begin(0).allowed).toBe(true);
	});

	it('成功すると失敗回数を消す', () => {
		const limiter = createLoginRateLimiter({ maxFailures: 2, windowMs: 1_000 });
		fail(limiter, 0);
		const attempt = limiter.begin(1);
		if (attempt.allowed) attempt.finish('success', 1);
		fail(limiter, 2);
		expect(limiter.begin(3).allowed).toBe(true);
	});

	it('同じ試行を二重に終えても枠を余分に返さない', () => {
		const limiter = createLoginRateLimiter({ maxFailures: 1, windowMs: 1_000 });
		const attempt = limiter.begin(0);
		if (!attempt.allowed) throw new Error('拒否されました');
		attempt.finish('error', 0);
		attempt.finish('error', 0);
		const next = limiter.begin(0);
		expect(next.allowed).toBe(true);
		expect(limiter.begin(0).allowed).toBe(false);
	});
});

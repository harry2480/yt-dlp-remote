import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRY_POLICY, decideRetry, retryDelayMs } from './retry-policy';

describe('retryDelayMs', () => {
	it('初回 10 秒から倍々に増え、120 秒で頭打ちになる', () => {
		expect([0, 1, 2, 3, 4, 5].map((n) => retryDelayMs(n))).toEqual([
			10_000, 20_000, 40_000, 80_000, 120_000, 120_000,
		]);
	});
});

describe('decideRetry', () => {
	it('ネットワーク障害は最大 3 回までリトライする', () => {
		expect(
			decideRetry({ retryCount: 0, stopReason: 'network_error', userRequestedStop: false }),
		).toEqual({
			retry: true,
			delayMs: 10_000,
		});
		expect(
			decideRetry({ retryCount: 2, stopReason: 'network_error', userRequestedStop: false }),
		).toEqual({
			retry: true,
			delayMs: 40_000,
		});
		expect(
			decideRetry({ retryCount: 3, stopReason: 'network_error', userRequestedStop: false }),
		).toEqual({
			retry: false,
		});
	});

	it('手動停止済みのジョブはリトライしない', () => {
		expect(
			decideRetry({ retryCount: 0, stopReason: 'network_error', userRequestedStop: true }),
		).toEqual({
			retry: false,
		});
		expect(
			decideRetry({ retryCount: 0, stopReason: 'user_requested', userRequestedStop: false }),
		).toEqual({ retry: false });
	});

	it.each([
		'stream_ended',
		'scheduled_end',
		'duration_limit',
		'maximum_duration',
		'disk_full',
		'process_error',
		'host_shutdown',
		'unknown',
	] as const)('%s はリトライしない', (stopReason) => {
		expect(decideRetry({ retryCount: 0, stopReason, userRequestedStop: false })).toEqual({
			retry: false,
		});
	});

	it('設定値で上限と待機時間を変えられる', () => {
		const policy = {
			...DEFAULT_RETRY_POLICY,
			maxAttempts: 5,
			initialDelayMs: 1_000,
			maxDelayMs: 3_000,
		};
		expect(
			decideRetry({ retryCount: 4, stopReason: 'network_error', userRequestedStop: false }, policy),
		).toEqual({ retry: true, delayMs: 3_000 });
	});
});

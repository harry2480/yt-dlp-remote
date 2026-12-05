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
	it('yt-dlp の異常終了もリトライする（§17.5）', () => {
		expect(
			decideRetry({ retryCount: 0, stopReason: 'process_error', userRequestedStop: false }),
		).toEqual({
			retry: true,
			delayMs: 10_000,
		});
	});

	it('再開時点で終了期限を過ぎるならリトライしない', () => {
		const base = { retryCount: 1, stopReason: 'network_error', userRequestedStop: false } as const;
		expect(decideRetry({ ...base, now: 0, deadlineAt: 20_001 })).toEqual({
			retry: true,
			delayMs: 20_000,
		});
		expect(decideRetry({ ...base, now: 0, deadlineAt: 20_000 })).toEqual({ retry: false });
		expect(() => decideRetry({ ...base, deadlineAt: 1 })).toThrow();
	});

	it('不正なリトライ回数は拒否する', () => {
		for (const retryCount of [Number.NaN, -1, 1.5]) {
			expect(() =>
				decideRetry({ retryCount, stopReason: 'network_error', userRequestedStop: false }),
			).toThrow(RangeError);
		}
	});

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

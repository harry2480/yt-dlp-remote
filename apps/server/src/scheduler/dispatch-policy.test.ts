import { describe, expect, it } from 'vitest';
import { DEFAULT_MISSED_SCHEDULE_GRACE_MS, decideDispatch } from './dispatch-policy';

const AT = new Date('2026-12-20T10:00:00.000Z');
const MINUTE = 60_000;

function decide(nowOffsetMs: number, options: { endAt?: Date; graceMs?: number } = {}) {
	return decideDispatch(
		{
			scheduledAt: AT,
			endType: options.endAt ? 'end_at' : 'stream_end',
			endAt: options.endAt ?? null,
		},
		new Date(AT.getTime() + nowOffsetMs),
		options.graceMs,
	);
}

describe('decideDispatch', () => {
	it('開始日時の前は実行しない', () => {
		expect(decide(-1)).toEqual({ action: 'wait' });
	});

	it('開始日時ちょうどに実行する', () => {
		expect(decide(0)).toEqual({ action: 'dispatch', delayMs: 0 });
	});

	it('開始日時から 30 分以内は遅延実行を許可する', () => {
		expect(decide(29 * MINUTE)).toEqual({ action: 'dispatch', delayMs: 29 * MINUTE });
		expect(decide(30 * MINUTE)).toEqual({ action: 'dispatch', delayMs: 30 * MINUTE });
	});

	it('開始日時から 30 分を超えたら missed にする', () => {
		expect(decide(30 * MINUTE + 1)).toEqual({ action: 'miss', reason: 'grace_exceeded' });
		expect(DEFAULT_MISSED_SCHEDULE_GRACE_MS).toBe(30 * MINUTE);
	});

	it('許容時間は設定値で変えられる', () => {
		expect(decide(10 * MINUTE, { graceMs: 5 * MINUTE })).toEqual({
			action: 'miss',
			reason: 'grace_exceeded',
		});
		expect(decide(50 * MINUTE, { graceMs: 60 * MINUTE })).toEqual({
			action: 'dispatch',
			delayMs: 50 * MINUTE,
		});
	});

	it('終了時刻を過ぎた予約は、許容時間内でも実行しない', () => {
		const endAt = new Date(AT.getTime() + 5 * MINUTE);
		expect(decide(5 * MINUTE, { endAt })).toEqual({ action: 'miss', reason: 'end_passed' });
		expect(decide(4 * MINUTE, { endAt })).toEqual({ action: 'dispatch', delayMs: 4 * MINUTE });
	});
});

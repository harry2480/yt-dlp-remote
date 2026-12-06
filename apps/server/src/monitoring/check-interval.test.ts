import { describe, expect, it } from 'vitest';
import {
	channelCheckIntervalMs,
	isChannelCheckDue,
	MAX_CHANNEL_CHECK_INTERVAL_MS,
} from './check-interval';

const MINUTE = 60_000;
const BASE = 5 * MINUTE;

describe('channelCheckIntervalMs', () => {
	it('エラーが無ければ基本の間隔', () => {
		expect(channelCheckIntervalMs(BASE, 0)).toBe(BASE);
	});

	it('連続エラー 1 回ごとに間隔を 2 倍にする', () => {
		expect(channelCheckIntervalMs(BASE, 1)).toBe(10 * MINUTE);
		expect(channelCheckIntervalMs(BASE, 2)).toBe(20 * MINUTE);
		expect(channelCheckIntervalMs(BASE, 3)).toBe(40 * MINUTE);
	});

	it('60 分を上限にする（連続エラー数が大きくてもあふれない）', () => {
		expect(channelCheckIntervalMs(BASE, 4)).toBe(MAX_CHANNEL_CHECK_INTERVAL_MS);
		expect(channelCheckIntervalMs(BASE, 1_000)).toBe(MAX_CHANNEL_CHECK_INTERVAL_MS);
		expect(channelCheckIntervalMs(60 * MINUTE, 1)).toBe(60 * MINUTE);
	});
});

describe('isChannelCheckDue', () => {
	const now = new Date('2026-12-20T10:00:00Z');
	const ago = (ms: number) => new Date(now.getTime() - ms);

	it('一度も確認していなければ確認する', () => {
		expect(isChannelCheckDue({ lastCheckedAt: null, consecutiveErrors: 0 }, BASE, now)).toBe(true);
	});

	it('基本の間隔が過ぎたら確認する', () => {
		expect(
			isChannelCheckDue({ lastCheckedAt: ago(BASE - 1), consecutiveErrors: 0 }, BASE, now),
		).toBe(false);
		expect(isChannelCheckDue({ lastCheckedAt: ago(BASE), consecutiveErrors: 0 }, BASE, now)).toBe(
			true,
		);
	});

	it('エラーが続くチャンネルは延ばした間隔で確認する', () => {
		const channel = { lastCheckedAt: ago(15 * MINUTE), consecutiveErrors: 2 };
		expect(isChannelCheckDue(channel, BASE, now)).toBe(false);
		expect(isChannelCheckDue({ ...channel, lastCheckedAt: ago(20 * MINUTE) }, BASE, now)).toBe(
			true,
		);
	});

	it('時計が大きく戻ったときも確認を止めない', () => {
		const future = new Date(now.getTime() + 2 * BASE);
		expect(isChannelCheckDue({ lastCheckedAt: future, consecutiveErrors: 0 }, BASE, now)).toBe(
			true,
		);
	});
});

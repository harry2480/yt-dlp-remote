import { describe, expect, it } from 'vitest';
import {
	channelMonitoringState,
	isChannelRuleExpired,
	isWithinRuleWindow,
	shouldCheckChannelNow,
} from './channel-rule-window';

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const SUN = 0;
const MON = 1;
const THU = 4;
const FRI = 5;

/** Asia/Tokyo の壁時計の時刻 */
function tokyo(value: string): Date {
	return new Date(`${value}:00+09:00`);
}

function rule(overrides: Partial<Parameters<typeof isWithinRuleWindow>[0]> = {}) {
	return {
		daysOfWeek: EVERY_DAY,
		startTime: '20:00',
		durationMinutes: 180,
		validUntil: null,
		enabled: true,
		...overrides,
	};
}

describe('isWithinRuleWindow', () => {
	it('前提：2026-12-18 は金曜、2026-12-20 は日曜', () => {
		expect(new Date('2026-12-18T12:00:00+09:00').getUTCDay()).toBe(FRI);
		expect(new Date('2026-12-20T12:00:00+09:00').getUTCDay()).toBe(SUN);
	});

	it.each([
		['2026-12-20T19:59', false],
		['2026-12-20T20:00', true],
		['2026-12-20T22:59', true],
		['2026-12-20T23:00', false],
	])('毎日 20:00 から 3 時間：%s は %s（開始ちょうどは中、終了ちょうどは外）', (at, expected) => {
		expect(isWithinRuleWindow(rule(), tokyo(at))).toBe(expected);
	});

	it.each([
		['金曜 23:30', '2026-12-18T23:30', true],
		['土曜 01:59（日をまたいだ続き）', '2026-12-19T01:59', true],
		['土曜 02:00', '2026-12-19T02:00', false],
		['土曜 23:30（土曜は対象外）', '2026-12-19T23:30', false],
		['木曜 23:30', '2026-12-17T23:30', false],
		['金曜 00:30（木曜に始まる時間帯は無い）', '2026-12-18T00:30', false],
	])('金曜 23:00 から 3 時間：%s は %s', (_label, at, expected) => {
		const friday = rule({ daysOfWeek: [FRI], startTime: '23:00' });
		expect(isWithinRuleWindow(friday, tokyo(at))).toBe(expected);
	});

	it('曜日は開始時刻の曜日で判定する（日曜 23:00 開始なら、月曜 01:00 も中）', () => {
		const sunday = rule({ daysOfWeek: [SUN], startTime: '23:00' });
		expect(isWithinRuleWindow(sunday, tokyo('2026-12-21T01:00'))).toBe(true);
		const monday = rule({ daysOfWeek: [MON], startTime: '23:00' });
		expect(isWithinRuleWindow(monday, tokyo('2026-12-21T01:00'))).toBe(false);
	});

	it('UTC ではなく Asia/Tokyo の日付・曜日で判定する', () => {
		// UTC では日曜 23:30 だが、Asia/Tokyo では月曜 08:30
		const at = new Date('2026-12-20T23:30:00Z');
		expect(isWithinRuleWindow(rule({ daysOfWeek: [MON], startTime: '08:00' }), at)).toBe(true);
		expect(isWithinRuleWindow(rule({ daysOfWeek: [SUN], startTime: '08:00' }), at)).toBe(false);
		// UTC では木曜 15:00 だが、Asia/Tokyo では金曜 00:00
		const midnight = new Date('2026-12-17T15:00:00Z');
		expect(isWithinRuleWindow(rule({ daysOfWeek: [FRI], startTime: '00:00' }), midnight)).toBe(
			true,
		);
		expect(isWithinRuleWindow(rule({ daysOfWeek: [THU], startTime: '00:00' }), midnight)).toBe(
			false,
		);
	});

	it('有効期限はその日の終わりまで。期限の日に始まった時間帯は日をまたいでも続く', () => {
		const limited = rule({ validUntil: '2026-12-20' });
		expect(isWithinRuleWindow(limited, tokyo('2026-12-20T20:30'))).toBe(true);
		expect(isWithinRuleWindow(limited, tokyo('2026-12-21T20:30'))).toBe(false);

		const overnight = rule({ startTime: '23:00', validUntil: '2026-12-20' });
		expect(isWithinRuleWindow(overnight, tokyo('2026-12-21T01:00'))).toBe(true);
		expect(isWithinRuleWindow(overnight, tokyo('2026-12-21T23:30'))).toBe(false);
	});

	it('24 時間の時間帯を毎日にすると、いつでも中になる', () => {
		const always = rule({ startTime: '00:00', durationMinutes: 24 * 60 });
		for (const at of ['2026-12-20T00:00', '2026-12-20T12:34', '2026-12-20T23:59']) {
			expect(isWithinRuleWindow(always, tokyo(at))).toBe(true);
		}
	});

	it('無効にしたルールの時間帯は中にならない', () => {
		expect(isWithinRuleWindow(rule({ enabled: false }), tokyo('2026-12-20T21:00'))).toBe(false);
	});
});

describe('isChannelRuleExpired', () => {
	it('無期限・期限の日までのルールは期限切れでない', () => {
		const at = tokyo('2026-12-20T23:59');
		expect(isChannelRuleExpired(rule(), at)).toBe(false);
		expect(isChannelRuleExpired(rule({ validUntil: '2026-12-20' }), at)).toBe(false);
	});

	it('期限の翌日（Asia/Tokyo）からは期限切れ。ただし期限の日に始まった時間帯が続く間は期限切れでない', () => {
		// UTC では 12/20 15:00 だが Asia/Tokyo では 12/21 00:00
		expect(
			isChannelRuleExpired(rule({ validUntil: '2026-12-20' }), new Date('2026-12-20T15:00:00Z')),
		).toBe(true);
		const overnight = rule({ startTime: '23:00', validUntil: '2026-12-20' });
		expect(isChannelRuleExpired(overnight, tokyo('2026-12-21T01:00'))).toBe(false);
		expect(isChannelRuleExpired(overnight, tokyo('2026-12-21T02:00'))).toBe(true);
	});
});

describe('channelMonitoringState・shouldCheckChannelNow', () => {
	const at = tokyo('2026-12-20T12:00');

	it('ルールが無いチャンネルは常に確認する', () => {
		expect(channelMonitoringState([], at)).toBe('always');
		expect(shouldCheckChannelNow([], at)).toBe(true);
	});

	it('無効なルールしか無いなら、時間帯に関係なく常に確認する', () => {
		const rules = [rule({ enabled: false }), rule({ enabled: false, validUntil: '2026-12-19' })];
		expect(channelMonitoringState(rules, at)).toBe('always');
		expect(shouldCheckChannelNow(rules, at)).toBe(true);
	});

	it('有効なルールがあれば、どれかの時間帯の中だけ確認する', () => {
		const evening = rule({ startTime: '20:00' });
		const noon = rule({ startTime: '11:30', durationMinutes: 60 });
		expect(channelMonitoringState([evening], at)).toBe('out_of_window');
		expect(shouldCheckChannelNow([evening], at)).toBe(false);
		expect(channelMonitoringState([evening, noon], at)).toBe('in_window');
		expect(shouldCheckChannelNow([evening, noon], at)).toBe(true);
		// 無効なルールの時間帯の中でも、有効なルールの時間帯の外なら確認しない
		expect(shouldCheckChannelNow([evening, { ...noon, enabled: false }], at)).toBe(false);
	});

	it('有効なルールがすべて期限切れなら確認しない（期限切れのルールも数え続ける）', () => {
		const expired = rule({ startTime: '11:30', validUntil: '2026-12-19' });
		expect(channelMonitoringState([expired], at)).toBe('expired');
		expect(shouldCheckChannelNow([expired], at)).toBe(false);
		// 無効なルールが別にあっても同じ
		expect(channelMonitoringState([expired, rule({ enabled: false })], at)).toBe('expired');
		// 期限内のルールが 1 件でもあれば、時間帯の外というだけ
		expect(channelMonitoringState([expired, rule({ startTime: '20:00' })], at)).toBe(
			'out_of_window',
		);
	});

	it('期限の日に始まった時間帯は、日をまたいでも終わりまで確認する', () => {
		const overnight = rule({ startTime: '23:00', validUntil: '2026-12-20' });
		expect(channelMonitoringState([overnight], tokyo('2026-12-21T01:00'))).toBe('in_window');
		expect(channelMonitoringState([overnight], tokyo('2026-12-21T02:00'))).toBe('expired');
	});
});

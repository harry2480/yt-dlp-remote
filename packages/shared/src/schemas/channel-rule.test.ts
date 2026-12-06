import { describe, expect, it } from 'vitest';
import { createChannelRuleRequestSchema, updateChannelRuleRequestSchema } from './channel-rule';

const valid = { daysOfWeek: [5], startTime: '20:00', durationMinutes: 180 };

describe('createChannelRuleRequestSchema', () => {
	it('既定は無期限・有効。曜日は重複を除いて昇順にする', () => {
		const parsed = createChannelRuleRequestSchema.parse({ ...valid, daysOfWeek: [6, 0, 6, 3] });
		expect(parsed).toEqual({
			daysOfWeek: [0, 3, 6],
			startTime: '20:00',
			durationMinutes: 180,
			validUntil: null,
			enabled: true,
		});
	});

	it.each([
		['曜日が空', { daysOfWeek: [] }],
		['範囲外の曜日', { daysOfWeek: [7] }],
		['小数の曜日', { daysOfWeek: [1.5] }],
		['24 時', { startTime: '24:00' }],
		['秒付きの時刻', { startTime: '20:00:00' }],
		['1 桁の時', { startTime: '8:00' }],
		['長さが 0', { durationMinutes: 0 }],
		['長さが 24 時間を超える', { durationMinutes: 24 * 60 + 1 }],
		['実在しない日付', { validUntil: '2026-02-30' }],
		['日時の形式', { validUntil: '2026-12-31T00:00:00Z' }],
		['未知の項目', { channelId: 'x' }],
	])('%s は拒否する', (_label, patch) => {
		expect(createChannelRuleRequestSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
	});

	it('長さは 24 時間まで、有効期限は実在する日付を受け付ける', () => {
		const parsed = createChannelRuleRequestSchema.parse({
			...valid,
			durationMinutes: 24 * 60,
			validUntil: '2028-02-29',
		});
		expect(parsed.durationMinutes).toBe(1440);
		expect(parsed.validUntil).toBe('2028-02-29');
	});
});

describe('updateChannelRuleRequestSchema', () => {
	it('変更する項目だけを受け付け、有効期限は null で無期限に戻せる', () => {
		expect(updateChannelRuleRequestSchema.parse({ validUntil: null })).toEqual({
			validUntil: null,
		});
		expect(updateChannelRuleRequestSchema.parse({ enabled: false })).toEqual({ enabled: false });
	});

	it('空の変更と未知の項目は拒否する', () => {
		expect(updateChannelRuleRequestSchema.safeParse({}).success).toBe(false);
		expect(updateChannelRuleRequestSchema.safeParse({ channelId: 'x' }).success).toBe(false);
	});
});

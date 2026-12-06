import type { ChannelRuleResponse } from '@app/shared';
import { describe, expect, it } from 'vitest';
import {
	buildChannelRuleCreate,
	buildChannelRuleUpdate,
	type ChannelRuleForm,
	channelRuleToForm,
	describeChannelRule,
	describeMonitoringState,
	emptyChannelRuleForm,
} from './channel-rule-form';

function form(overrides: Partial<ChannelRuleForm> = {}): ChannelRuleForm {
	return { ...emptyChannelRuleForm(), ...overrides };
}

const RULE: ChannelRuleResponse = {
	id: 'rule-1',
	channelId: 'channel-1',
	daysOfWeek: [5, 6],
	startTime: '23:00',
	durationMinutes: 90,
	validUntil: '2027-03-31',
	enabled: true,
	createdAt: '2026-12-20T00:00:00.000Z',
	updatedAt: '2026-12-20T00:00:00.000Z',
};

describe('buildChannelRuleCreate', () => {
	it('既定は毎日 20:00 から 3 時間、無期限', () => {
		expect(buildChannelRuleCreate(form())).toEqual({
			ok: true,
			body: {
				daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
				startTime: '20:00',
				durationMinutes: 180,
				validUntil: null,
				enabled: true,
			},
		});
	});

	it('時間と分から長さを求め、有効期限の日付を送る', () => {
		const built = buildChannelRuleCreate(
			form({ daysOfWeek: [6, 5], hours: '1', minutes: '30', validUntil: '2027-03-31' }),
		);
		expect(built).toMatchObject({
			ok: true,
			body: { daysOfWeek: [5, 6], durationMinutes: 90, validUntil: '2027-03-31' },
		});
	});

	it.each([
		['曜日が無い', { daysOfWeek: [] }],
		['開始時刻が空', { startTime: '' }],
		['長さが 0', { hours: '0', minutes: '0' }],
		['長さが 24 時間を超える', { hours: '24', minutes: '1' }],
		['長さが数でない', { hours: 'x' }],
		['長さが小数', { minutes: '1.5' }],
	])('%s ならメッセージを返す', (_label, overrides) => {
		expect(buildChannelRuleCreate(form(overrides)).ok).toBe(false);
	});
});

describe('buildChannelRuleUpdate', () => {
	it('変えた項目だけを送り、有効期限を空にすると null（無期限）を送る', () => {
		const initial = channelRuleToForm(RULE);
		expect(initial).toEqual({
			daysOfWeek: [5, 6],
			startTime: '23:00',
			hours: '1',
			minutes: '30',
			validUntil: '2027-03-31',
			enabled: true,
		});
		expect(
			buildChannelRuleUpdate({ ...initial, startTime: '22:00', validUntil: '' }, initial),
		).toEqual({ ok: true, body: { startTime: '22:00', validUntil: null } });
		expect(buildChannelRuleUpdate({ ...initial, hours: '0', minutes: '90' }, initial)).toEqual({
			ok: false,
			message: '変更された項目がありません',
		});
	});
});

describe('describeChannelRule', () => {
	it('曜日（月曜始まり）・開始時刻・長さ・終了時刻を表す', () => {
		expect(describeChannelRule(RULE)).toBe('金・土 23:00 から 1 時間 30 分（翌 00:30 まで）');
		expect(
			describeChannelRule({
				daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
				startTime: '20:00',
				durationMinutes: 180,
			}),
		).toBe('毎日 20:00 から 3 時間（23:00 まで）');
		expect(
			describeChannelRule({ daysOfWeek: [0, 1], startTime: '08:15', durationMinutes: 45 }),
		).toBe('月・日 08:15 から 45 分（09:00 まで）');
	});
});

describe('describeMonitoringState', () => {
	// Asia/Tokyo の 2026-12-20（日曜）12:00
	const at = new Date('2026-12-20T12:00:00+09:00');
	const base = { ...RULE, daysOfWeek: [0, 1, 2, 3, 4, 5, 6], validUntil: null };

	it('サーバーの判定と同じ分類で、監視しているかどうかを表す', () => {
		expect(describeMonitoringState([], at)).toContain('常に監視します');
		expect(describeMonitoringState([{ ...base, enabled: false }], at)).toBe(
			'有効な時間帯が無いため、常に監視します。',
		);
		expect(describeMonitoringState([{ ...base, startTime: '11:30' }], at)).toContain(
			'時間帯の中のため監視しています',
		);
		expect(describeMonitoringState([{ ...base, startTime: '20:00' }], at)).toContain(
			'時間帯の外のため監視していません',
		);
		expect(
			describeMonitoringState([{ ...base, startTime: '11:30', validUntil: '2026-12-19' }], at),
		).toContain('すべて期限切れのため監視していません');
	});
});

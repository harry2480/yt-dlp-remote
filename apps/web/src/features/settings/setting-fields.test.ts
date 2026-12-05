import { describe, expect, it } from 'vitest';
import {
	commitSettingNumber,
	formatSettingNumber,
	numberField,
	settingRange,
	UNIT,
} from './setting-fields';

const waitField = numberField('max_live_wait', '最大待機時間', '分', UNIT.MINUTE);
const diskField = numberField('minimum_free_disk', '最低空き容量', 'GB', UNIT.GB);
const hoursField = numberField('max_recording_duration', '最大録画時間', '時間', UNIT.HOUR);
const countField = numberField('max_concurrent_recordings', '同時録画数', '件');

describe('formatSettingNumber', () => {
	it('保存値を画面の単位に直す', () => {
		expect(formatSettingNumber(7200, UNIT.MINUTE)).toBe('120');
		expect(formatSettingNumber(10 * UNIT.GB, UNIT.GB)).toBe('10');
		expect(formatSettingNumber(90, UNIT.MINUTE)).toBe('1.5');
		expect(formatSettingNumber(100, UNIT.MINUTE)).toBe('1.67');
	});
});

describe('settingRange', () => {
	it('設定のスキーマの範囲を画面の単位で返す', () => {
		expect(settingRange(waitField)).toEqual({ min: 0, max: 24 * 60 });
		expect(settingRange(countField)).toEqual({ min: 1, max: 10 });
	});
});

describe('commitSettingNumber', () => {
	it('画面の単位から保存値に直す', () => {
		expect(commitSettingNumber(waitField, '30', 7200)).toEqual({ kind: 'change', value: 1800 });
		expect(commitSettingNumber(diskField, '20', 10 * UNIT.GB)).toEqual({
			kind: 'change',
			value: 20 * UNIT.GB,
		});
	});

	it('表示したままの値は送らない（丸めた表示の値を書き換えない）', () => {
		expect(commitSettingNumber(waitField, '1.67', 100)).toEqual({ kind: 'unchanged' });
		expect(commitSettingNumber(waitField, ' 120 ', 7200)).toEqual({ kind: 'unchanged' });
		expect(commitSettingNumber(waitField, '120.0', 7200)).toEqual({ kind: 'unchanged' });
	});

	it('数値でない・範囲外・整数でない値は受け付けない', () => {
		expect(commitSettingNumber(waitField, '', 7200).kind).toBe('invalid');
		expect(commitSettingNumber(waitField, 'abc', 7200).kind).toBe('invalid');
		expect(commitSettingNumber(waitField, '2000', 7200)).toEqual({
			kind: 'invalid',
			message: '最大待機時間は 0〜1440 分の範囲で入力してください。',
		});
		expect(commitSettingNumber(countField, '0', 3).kind).toBe('invalid');
		// 下限 60 秒（約 0.0167 時間）は、入力して通る 0.02 と示す
		expect(commitSettingNumber(hoursField, '0.01', 86400)).toEqual({
			kind: 'invalid',
			message: '最大録画時間は 0.02〜24 時間の範囲で入力してください。',
		});
		// 0 でない入力が丸めで 0 秒にならない
		expect(commitSettingNumber(waitField, '0.001', 7200).kind).toBe('invalid');
		expect(commitSettingNumber(waitField, '0', 7200)).toEqual({ kind: 'change', value: 0 });
		expect(commitSettingNumber(countField, '1.5', 3)).toEqual({
			kind: 'invalid',
			message: '同時録画数は整数で入力してください。',
		});
	});
});

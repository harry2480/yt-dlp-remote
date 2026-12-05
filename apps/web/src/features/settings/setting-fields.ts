import { type EditableSettings, editableSettingSchemas } from '@app/shared';

/**
 * 設定画面の数値の項目（要件定義 §12.8・§19）。
 * API は秒・バイトなどで値を持つため、画面では分・時間・GB などに直して入力する。
 */

type NumberSettingKey = {
	[K in keyof EditableSettings]: EditableSettings[K] extends number ? K : never;
}[keyof EditableSettings];

export type NumberField = {
	key: NumberSettingKey;
	label: string;
	/** 画面の単位の名前（例: 分） */
	unit: string;
	/** 画面の 1 単位が保存値でいくつか（例: 分なら 60） */
	scale: number;
	hint?: string;
};

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const GB = 1024 ** 3;

export function numberField(
	key: NumberSettingKey,
	label: string,
	unit: string,
	scale = 1,
	hint?: string,
): NumberField {
	return { key, label, unit, scale, ...(hint ? { hint } : {}) };
}

export const UNIT = { MINUTE, HOUR, GB } as const;

/** 保存値を画面の単位で表す。小数は 2 桁まで */
export function formatSettingNumber(stored: number, scale: number): string {
	return String(Math.round((stored / scale) * 100) / 100);
}

/** 入力できる範囲（画面の単位）。設定のスキーマから求める */
export function settingRange(field: NumberField): { min: number; max: number } {
	const schema = editableSettingSchemas[field.key];
	return {
		min: (schema.minValue ?? 0) / field.scale,
		max: (schema.maxValue ?? Number.MAX_SAFE_INTEGER) / field.scale,
	};
}

type NumberCommit =
	| { kind: 'unchanged' }
	| { kind: 'invalid'; message: string }
	| { kind: 'change'; value: number };

/**
 * 入力欄の文字列から、保存する値を決める。
 * 表示した値のまま（丸めた表示を含む）なら送らない。秒単位の値を分単位の入力で書き換えないため
 */
export function commitSettingNumber(
	field: NumberField,
	text: string,
	stored: number,
): NumberCommit {
	const trimmed = text.trim();
	if (trimmed === formatSettingNumber(stored, field.scale)) return { kind: 'unchanged' };
	const display = Number(trimmed);
	if (trimmed === '' || !Number.isFinite(display)) {
		return { kind: 'invalid', message: `${field.label}には数値を入力してください。` };
	}
	if (field.scale === 1 && !Number.isInteger(display)) {
		return { kind: 'invalid', message: `${field.label}は整数で入力してください。` };
	}
	const value = Math.round(display * field.scale);
	if (value === 0 && display !== 0) {
		return { kind: 'invalid', message: `${field.label}が小さすぎます。` };
	}
	if (value === stored) return { kind: 'unchanged' };
	if (!editableSettingSchemas[field.key].safeParse(value).success) {
		const { min, max } = settingRange(field);
		return {
			kind: 'invalid',
			// 小数 2 桁に丸めても範囲の内側に収まるよう、下限は切り上げ・上限は切り捨てる
			message: `${field.label}は ${Math.ceil(min * 100) / 100}〜${Math.floor(max * 100) / 100} ${field.unit}の範囲で入力してください。`,
		};
	}
	return { kind: 'change', value };
}

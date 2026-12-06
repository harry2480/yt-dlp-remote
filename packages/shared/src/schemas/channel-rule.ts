import { z } from 'zod';

/**
 * 定期録画ルール（チャンネルを監視する時間帯、要件定義 FR-015、§9.10.1）。
 * 時刻と日付は Asia/Tokyo（夏時間なし）で表す。予約は前もって作らず、時間帯の中で配信を検知したときに録画する。
 */

/** 曜日（0 = 日曜 〜 6 = 土曜。Date#getDay と同じ） */
export const DAYS_OF_WEEK = [0, 1, 2, 3, 4, 5, 6] as const;

/** 時間帯の長さの上限（分）。24 時間 */
export const CHANNEL_RULE_MAX_DURATION_MINUTES = 24 * 60;

/** 開始時刻（Asia/Tokyo の HH:mm、24 時間制） */
const START_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD が実在する日付か（2026-02-30 などを拒否する） */
function isValidDate(value: string): boolean {
	if (!DATE_PATTERN.test(value)) return false;
	const date = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** 曜日の一覧。重複を除いて昇順に並べる。すべての曜日なら毎日 */
const daysOfWeekSchema = z
	.array(z.number().int().min(0).max(6))
	.min(1, '曜日を 1 つ以上選んでください')
	.transform((values) => [...new Set(values)].sort((a, b) => a - b));

const startTimeSchema = z
	.string()
	.regex(START_TIME_PATTERN, '開始時刻は HH:mm（00:00〜23:59）で入力してください');

const durationMinutesSchema = z.number().int().min(1).max(CHANNEL_RULE_MAX_DURATION_MINUTES);

/** 有効期限（Asia/Tokyo の日付 YYYY-MM-DD。その日の終わりまで有効）。null なら無期限 */
const validUntilSchema = z
	.string()
	.refine(isValidDate, '有効期限は YYYY-MM-DD の日付で入力してください')
	.nullable();

/** POST /api/v1/channels/:id/rules のリクエスト */
export const createChannelRuleRequestSchema = z
	.object({
		daysOfWeek: daysOfWeekSchema,
		startTime: startTimeSchema,
		durationMinutes: durationMinutesSchema,
		validUntil: validUntilSchema.default(null),
		enabled: z.boolean().default(true),
	})
	.strict();

export type CreateChannelRuleRequest = z.infer<typeof createChannelRuleRequestSchema>;

/** PATCH /api/v1/channels/:id/rules/:ruleId のリクエスト。変更する項目だけを送る */
export const updateChannelRuleRequestSchema = z
	.object({
		daysOfWeek: daysOfWeekSchema,
		startTime: startTimeSchema,
		durationMinutes: durationMinutesSchema,
		validUntil: validUntilSchema,
		enabled: z.boolean(),
	})
	.partial()
	.strict()
	.refine((value) => Object.keys(value).length > 0, { message: '変更する項目がありません' });

export type UpdateChannelRuleRequest = z.infer<typeof updateChannelRuleRequestSchema>;

/** 定期録画ルールの応答 */
export type ChannelRuleResponse = {
	id: string;
	channelId: string;
	/** 曜日（0 = 日曜 〜 6 = 土曜、昇順）。7 つすべてなら毎日 */
	daysOfWeek: number[];
	/** 開始時刻（Asia/Tokyo の HH:mm） */
	startTime: string;
	durationMinutes: number;
	/** 有効期限（Asia/Tokyo の日付。その日の終わりまで）。null なら無期限 */
	validUntil: string | null;
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
};

/** GET /api/v1/channels/:id/rules の応答 */
export type ChannelRuleListResponse = { items: ChannelRuleResponse[] };

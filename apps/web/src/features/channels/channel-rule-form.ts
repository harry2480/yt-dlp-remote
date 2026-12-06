import {
	CHANNEL_RULE_MAX_DURATION_MINUTES,
	type ChannelRuleResponse,
	type CreateChannelRuleRequest,
	channelMonitoringState,
	createChannelRuleRequestSchema,
	type UpdateChannelRuleRequest,
	updateChannelRuleRequestSchema,
} from '@app/shared';

/**
 * 定期録画ルール（チャンネルを監視する時間帯、要件定義 FR-015）の入力。
 * 時刻と日付は Asia/Tokyo。長さは時間と分に分けて入力する。
 */
export type ChannelRuleForm = {
	/** 曜日（0 = 日曜 〜 6 = 土曜） */
	daysOfWeek: number[];
	/** 開始時刻（HH:mm） */
	startTime: string;
	hours: string;
	minutes: string;
	/** 有効期限（YYYY-MM-DD）。空なら無期限 */
	validUntil: string;
	enabled: boolean;
};

type Built<T> = { ok: true; body: T } | { ok: false; message: string };

const DAY_LABELS = ['日', '月', '火', '水', '木', '金', '土'] as const;

/** 画面に並べる曜日の順（月曜始まり） */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

export function dayLabel(day: number): string {
	return DAY_LABELS[day] ?? '';
}

export function emptyChannelRuleForm(): ChannelRuleForm {
	return {
		daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
		startTime: '20:00',
		hours: '3',
		minutes: '0',
		validUntil: '',
		enabled: true,
	};
}

export function channelRuleToForm(rule: ChannelRuleResponse): ChannelRuleForm {
	return {
		daysOfWeek: [...rule.daysOfWeek],
		startTime: rule.startTime,
		hours: String(Math.floor(rule.durationMinutes / 60)),
		minutes: String(rule.durationMinutes % 60),
		validUntil: rule.validUntil ?? '',
		enabled: rule.enabled,
	};
}

/** 時間と分の入力から長さ（分）を求める。整数でなければ null */
function durationMinutes(form: ChannelRuleForm): number | null {
	const hours = form.hours.trim() === '' ? 0 : Number(form.hours);
	const minutes = form.minutes.trim() === '' ? 0 : Number(form.minutes);
	if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours < 0 || minutes < 0) {
		return null;
	}
	return hours * 60 + minutes;
}

/** 入力を検証し、POST /channels/:id/rules の本文を作る */
export function buildChannelRuleCreate(form: ChannelRuleForm): Built<CreateChannelRuleRequest> {
	if (form.daysOfWeek.length === 0) return { ok: false, message: '曜日を 1 つ以上選んでください' };
	if (!/^\d{2}:\d{2}$/.test(form.startTime)) {
		return { ok: false, message: '開始時刻を入力してください' };
	}
	const duration = durationMinutes(form);
	if (duration === null || duration < 1 || duration > CHANNEL_RULE_MAX_DURATION_MINUTES) {
		return { ok: false, message: '長さは 1 分から 24 時間までで入力してください' };
	}
	const parsed = createChannelRuleRequestSchema.safeParse({
		daysOfWeek: form.daysOfWeek,
		startTime: form.startTime,
		durationMinutes: duration,
		validUntil: form.validUntil === '' ? null : form.validUntil,
		enabled: form.enabled,
	});
	return parsed.success
		? { ok: true, body: parsed.data }
		: { ok: false, message: '入力内容を確認してください' };
}

/** 入力から PATCH /channels/:id/rules/:ruleId の本文を作る。変えた項目だけを送る */
export function buildChannelRuleUpdate(
	form: ChannelRuleForm,
	initial: ChannelRuleForm,
): Built<UpdateChannelRuleRequest> {
	const next = buildChannelRuleCreate(form);
	if (!next.ok) return next;
	const before = buildChannelRuleCreate(initial);
	const patch: Record<string, unknown> = {};
	const current = next.body;
	const previous = before.ok ? before.body : undefined;
	if (current.daysOfWeek.join(',') !== previous?.daysOfWeek.join(',')) {
		patch.daysOfWeek = current.daysOfWeek;
	}
	if (current.startTime !== previous?.startTime) patch.startTime = current.startTime;
	if (current.durationMinutes !== previous?.durationMinutes) {
		patch.durationMinutes = current.durationMinutes;
	}
	if (current.validUntil !== previous?.validUntil) patch.validUntil = current.validUntil;
	if (current.enabled !== previous?.enabled) patch.enabled = current.enabled;
	if (Object.keys(patch).length === 0) return { ok: false, message: '変更された項目がありません' };
	const parsed = updateChannelRuleRequestSchema.safeParse(patch);
	return parsed.success
		? { ok: true, body: parsed.data }
		: { ok: false, message: '入力内容を確認してください' };
}

function formatDuration(minutes: number): string {
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	if (hours === 0) return `${rest} 分`;
	return rest === 0 ? `${hours} 時間` : `${hours} 時間 ${rest} 分`;
}

/** 時間帯の説明。例：「金・土 23:00 から 3 時間（翌 02:00 まで）」 */
export function describeChannelRule(
	rule: Pick<ChannelRuleResponse, 'daysOfWeek' | 'startTime' | 'durationMinutes'>,
): string {
	const days =
		rule.daysOfWeek.length === 7
			? '毎日'
			: WEEKDAY_ORDER.filter((day) => rule.daysOfWeek.includes(day))
					.map(dayLabel)
					.join('・');
	const [hours, minutes] = rule.startTime.split(':').map(Number);
	const end = (hours ?? 0) * 60 + (minutes ?? 0) + rule.durationMinutes;
	const endText = `${String(Math.floor(end / 60) % 24).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
	const nextDay = end >= 24 * 60 ? '翌 ' : '';
	return `${days} ${rule.startTime} から ${formatDuration(rule.durationMinutes)}（${nextDay}${endText} まで）`;
}

/**
 * チャンネルの監視の状態の説明。サーバーの監視ループと同じ判定（channelMonitoringState）で分類する。
 * 画面を開いた時点の目安で、実際の判定はサーバー時刻で行う
 */
export function describeMonitoringState(
	rules: readonly ChannelRuleResponse[],
	now: Date = new Date(),
): string {
	switch (channelMonitoringState(rules, now)) {
		case 'always':
			return rules.length === 0
				? '時間帯の指定はありません（常に監視します）。'
				: '有効な時間帯が無いため、常に監視します。';
		case 'in_window':
			return 'いまは時間帯の中のため監視しています。';
		case 'out_of_window':
			return 'いまは時間帯の外のため監視していません。有効な時間帯のどれかの中だけ監視します。';
		case 'expired':
			return '有効な時間帯がすべて期限切れのため監視していません。期限を延ばすか時間帯を削除すると再開します。';
	}
}

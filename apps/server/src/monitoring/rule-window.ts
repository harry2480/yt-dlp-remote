/**
 * 定期録画ルール（チャンネルを監視する時間帯）の判定（要件定義 FR-015）。
 * 判定はサーバー時刻（UTC の瞬間）を Asia/Tokyo の壁時計に直して行う。Asia/Tokyo は夏時間が無いため +09:00 固定で計算する。
 *
 * - 有効なルールの無いチャンネルは常に確認する。有効なルールが 1 件でもあれば、どれかのルールの時間帯の中だけ確認する
 * - 時間帯は日をまたいでよい。曜日と有効期限は、時間帯の開始時刻の日付（Asia/Tokyo）で判定する
 * - 有効期限はその日の終わり（Asia/Tokyo）まで有効。期限の日に始まった時間帯は、日をまたいでも終わりまで続く
 */

type ChannelRuleWindow = {
	/** 曜日（0 = 日曜 〜 6 = 土曜） */
	daysOfWeek: readonly number[];
	/** 開始時刻（Asia/Tokyo の HH:mm） */
	startTime: string;
	durationMinutes: number;
	/** 有効期限（Asia/Tokyo の日付 YYYY-MM-DD）。null なら無期限 */
	validUntil: string | null;
	enabled: boolean;
};

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Asia/Tokyo の UTC からのずれ（夏時間なし） */
const TOKYO_OFFSET_MS = 9 * 60 * MINUTE_MS;

/** 1970-01-01（Asia/Tokyo）から数えた日の番号 */
function tokyoDayNumber(at: Date): number {
	return Math.floor((at.getTime() + TOKYO_OFFSET_MS) / DAY_MS);
}

/** 日の番号の曜日。1970-01-01 は木曜（4） */
function dayOfWeek(dayNumber: number): number {
	return (((dayNumber + 4) % 7) + 7) % 7;
}

/** 日の番号の日付（YYYY-MM-DD） */
function dateString(dayNumber: number): string {
	return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
}

function startMinutes(startTime: string): number {
	const [hours, minutes] = startTime.split(':').map(Number);
	return (hours ?? 0) * 60 + (minutes ?? 0);
}

/** その日（日の番号）に始まる時間帯があるか（曜日・有効期限） */
function startsOn(rule: ChannelRuleWindow, dayNumber: number): boolean {
	if (!rule.daysOfWeek.includes(dayOfWeek(dayNumber))) return false;
	return rule.validUntil === null || dateString(dayNumber) <= rule.validUntil;
}

/**
 * いまがルールの時間帯の中か。時間帯は最長 24 時間なので、今日と前日に始まる時間帯だけを調べればよい。
 * 開始時刻ちょうどは中、終了時刻ちょうどは外とする
 */
export function isWithinRuleWindow(rule: ChannelRuleWindow, now: Date): boolean {
	if (!rule.enabled) return false;
	const today = tokyoDayNumber(now);
	for (const day of [today, today - 1]) {
		if (!startsOn(rule, day)) continue;
		const start = day * DAY_MS - TOKYO_OFFSET_MS + startMinutes(rule.startTime) * MINUTE_MS;
		const end = start + rule.durationMinutes * MINUTE_MS;
		if (start <= now.getTime() && now.getTime() < end) return true;
	}
	return false;
}

/**
 * ルールが「有効なルール」として監視を時間帯に絞るか。無効にしたルールと、有効期限を過ぎたルールは数えない。
 * 期限の日に始まった時間帯が日をまたいで続いている間は、まだ有効とみなす
 */
export function isRuleInEffect(rule: ChannelRuleWindow, now: Date): boolean {
	if (!rule.enabled) return false;
	if (rule.validUntil === null || dateString(tokyoDayNumber(now)) <= rule.validUntil) return true;
	return isWithinRuleWindow(rule, now);
}

/** いまチャンネルを確認するか。有効なルールが無ければ常に確認し、あればどれかの時間帯の中だけ確認する */
export function shouldCheckChannelNow(rules: readonly ChannelRuleWindow[], now: Date): boolean {
	const effective = rules.filter((rule) => isRuleInEffect(rule, now));
	if (effective.length === 0) return true;
	return effective.some((rule) => isWithinRuleWindow(rule, now));
}

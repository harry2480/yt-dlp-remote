/**
 * 画面の日時入力（datetime-local）と ISO 8601 の変換。
 * 入力は端末のタイムゾーンによらず Asia/Tokyo（+09:00、夏時間なし）として扱う（CLAUDE.md）。
 */
const TOKYO_OFFSET = '+09:00';
const TOKYO_OFFSET_MS = 9 * 60 * 60 * 1000;
const LOCAL_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** "2026-12-20T18:00" → "2026-12-20T18:00:00+09:00"。形式が違えば null */
export function tokyoLocalToIso(value: string): string | null {
	if (!LOCAL_PATTERN.test(value)) return null;
	const iso = `${value}:00${TOKYO_OFFSET}`;
	return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/** 日時を datetime-local の値（Asia/Tokyo）にする。秒は切り捨てる */
export function toTokyoLocal(date: Date): string {
	return new Date(date.getTime() + TOKYO_OFFSET_MS).toISOString().slice(0, 16);
}

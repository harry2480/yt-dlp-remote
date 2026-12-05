/** 表示用の日時の整形。DB は UTC、表示は Asia/Tokyo（CLAUDE.md） */
const DISPLAY_TIME_ZONE = 'Asia/Tokyo';

const dateTimeFormat = new Intl.DateTimeFormat('ja-JP', {
	timeZone: DISPLAY_TIME_ZONE,
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
	second: '2-digit',
	hour12: false,
});

/** 例: 2026/12/05 21:30:15 */
export function formatDateTime(date: Date): string {
	return dateTimeFormat.format(date);
}

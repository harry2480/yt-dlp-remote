/**
 * 録画ファイルの命名（要件定義 §8.3）。
 * `配信タイトル_動画ID_録画開始日時.拡張子`。タイトルが無い場合は `動画ID_録画開始日時.拡張子`。
 */

/** APFS のファイル名の上限は 255 バイト（UTF-8）。重複時の連番の分を残す */
export const MAX_FILE_NAME_BYTES = 240;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
/** 拡張子（例: mp4、m4a、mp4.part） */
const EXTENSION = /^[a-z0-9]{1,5}(\.part)?$/;

/** ファイル名に使えない文字、制御文字、Unicode の方向制御文字 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を取り除くための正規表現
const UNSAFE_CHARACTERS = /[/\\:*?"<>|\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g;

const encoder = new TextEncoder();

export function utf8Length(value: string): number {
	return encoder.encode(value).length;
}

/** 文字の途中で切らずに、UTF-8 で maxBytes 以内に収める */
export function truncateUtf8(value: string, maxBytes: number): string {
	if (maxBytes <= 0) return '';
	let result = '';
	let bytes = 0;
	for (const character of value) {
		const size = utf8Length(character);
		if (bytes + size > maxBytes) break;
		result += character;
		bytes += size;
	}
	return result;
}

/** 配信タイトルなどをファイル名の一部として安全な文字列にする */
export function sanitizeFileNameComponent(value: string): string {
	return (
		value
			.normalize('NFC')
			// 改行やタブは空白として扱い、その後で残りの危険な文字を置き換える
			.replace(/\s+/g, ' ')
			.replace(UNSAFE_CHARACTERS, '_')
			.trim()
			// 隠しファイルや「.」「..」にならないよう、先頭のドットを除く
			.replace(/^\.+/, '')
			.replace(/[. ]+$/, '')
	);
}

/** 録画開始日時を Asia/Tokyo の `YYYYMMDD-HHmmss` にする */
export function formatFileTimestamp(date: Date): string {
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Asia/Tokyo',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hourCycle: 'h23',
	}).formatToParts(date);
	const get = (type: Intl.DateTimeFormatPartTypes) =>
		parts.find((part) => part.type === type)?.value ?? '00';
	return `${get('year')}${get('month')}${get('day')}-${get('hour')}${get('minute')}${get('second')}`;
}

type RecordingFileNameInput = {
	/** 録画開始時点で取得したタイトル。未取得なら null */
	title: string | null;
	videoId: string;
	startedAt: Date;
	extension: string;
	maxBytes?: number;
};

export function buildRecordingFileName(input: RecordingFileNameInput): string {
	if (!VIDEO_ID.test(input.videoId)) throw new Error('動画 ID の形式が正しくありません');
	const extension = input.extension.toLowerCase();
	if (!EXTENSION.test(extension)) throw new Error('拡張子の形式が正しくありません');
	if (Number.isNaN(input.startedAt.getTime())) throw new Error('録画開始日時が正しくありません');

	const suffix = `${input.videoId}_${formatFileTimestamp(input.startedAt)}.${extension}`;
	const maxBytes = input.maxBytes ?? MAX_FILE_NAME_BYTES;
	const title = sanitizeFileNameComponent(input.title ?? '');
	const titleBytes = maxBytes - utf8Length(`_${suffix}`);
	const truncated = sanitizeFileNameComponent(truncateUtf8(title, titleBytes));
	return truncated ? `${truncated}_${suffix}` : suffix;
}

/** 同名のファイルがある場合の候補名（`name_2.mp4` など）。n = 1 は元の名前 */
export function withSequenceNumber(fileName: string, n: number): string {
	if (n <= 1) return fileName;
	const match = /^(.*?)(\.[a-z0-9]{1,5}(\.part)?)$/.exec(fileName);
	const [stem, extension] = match ? [match[1], match[2]] : [fileName, ''];
	return `${stem}_${n}${extension}`;
}

import { formatProgress, parseProgressLine } from '../recording/progress';

/**
 * 録画プロセスの出力行から、画面へ通知してよい進捗だけを取り出す（要件定義 §14、security.md §8）。
 * yt-dlp の標準出力には保存先の絶対パス（Destination、Merger など）や URL を含む行があるため、
 * 構造化した進捗行（`--progress-template`、§7.4）は数値だけから文を組み立てる。
 * それ以外では `[download]` の進捗行（割合・バイト数・フラグメント）だけを許可リストで通す。それ以外は null。
 */
const PROGRESS_LINE = /^\[download\]\s+(?:\d|100%|~)/;

/**
 * パスや URL らしい語の始まり（`/`・`\`・`~/`・ドライブ名で始まる語、スキーム付きの URL）。
 * 進捗行の `~`（概算）や `MiB/s`・`5/100` は語の途中か単独なので対象外
 */
const PATH_OR_URL = /(?:^|[\s"'(=])(?:\/|\\|~\/|[a-z]:\\|[a-z][a-z0-9+.-]*:\/\/)/i;

/** 通知する進捗の最大長 */
const MAX_LENGTH = 200;

export function toProgressMessage(line: string): string | null {
	const structured = parseProgressLine(line);
	if (structured !== null) return formatProgress(structured);
	const trimmed = line.trim();
	if (!PROGRESS_LINE.test(trimmed)) return null;
	// 進捗行でも、パスや URL を含むものは通さない（速度の `MiB/s` は語の途中なので対象外）
	if (PATH_OR_URL.test(trimmed.replace(/^\[download\]\s+/, ''))) return null;
	return trimmed.slice(0, MAX_LENGTH);
}

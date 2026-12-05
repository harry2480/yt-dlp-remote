/**
 * yt-dlp の構造化した進捗（要件定義 §7.4）。
 * `--progress-template` で、進捗フック（progress）の値だけを JSON の 1 行にして出させ、それを解析する。
 * ファイル名など保存先のパスを含む項目は出させない。解析できない行は null を返し、録画は続ける。
 *
 * テンプレートの展開結果は yt-dlp 2026.08.19 の evaluate_outtmpl で有効な JSON になることを確かめた。
 * 【未検証】実際のライブ配信の録画中にこの形式の行が出ることは実機で確かめていない（#58）。
 * 念のため、数値でない値はすべて「不明」として扱う。
 */

/** 進捗行の目印。yt-dlp の通常の出力（`[download]` など）と区別する */
const PROGRESS_LINE_PREFIX = '[progress] ';

/** yt-dlp の進捗フックから取り出す項目 */
const PROGRESS_FIELDS = [
	'status',
	'downloaded_bytes',
	'total_bytes',
	'total_bytes_estimate',
	'speed',
	'eta',
	'elapsed',
	'fragment_index',
	'fragment_count',
] as const;

/** `--progress-template` に渡す値。`download:` はダウンロード中の進捗に使うという指定 */
export const YTDLP_PROGRESS_TEMPLATE = `download:${PROGRESS_LINE_PREFIX}{${PROGRESS_FIELDS.map(
	// 値が無いとき yt-dlp は引用符なしの NA を出し JSON が壊れるため、`|null` で既定値を null にする
	(field) => `"${field}":%(progress.${field}|null)j`,
).join(',')}}`;

const STATUSES = ['downloading', 'finished', 'error'] as const;

type RecordingProgress = {
	status: (typeof STATUSES)[number] | null;
	downloadedBytes: number | null;
	/** 総バイト数。確定値が無ければ推定値 */
	totalBytes: number | null;
	totalIsEstimate: boolean;
	/** バイト/秒 */
	speed: number | null;
	/** 残り秒数 */
	eta: number | null;
	elapsed: number | null;
	fragmentIndex: number | null;
	fragmentCount: number | null;
};

function toNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function toStatus(value: unknown): RecordingProgress['status'] {
	return STATUSES.find((status) => status === value) ?? null;
}

/** 進捗行を解析する。進捗行でない、または JSON として読めない行は null */
export function parseProgressLine(line: string): RecordingProgress | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith(PROGRESS_LINE_PREFIX.trim())) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed.slice(PROGRESS_LINE_PREFIX.trim().length));
	} catch {
		return null;
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	const total = toNumber(record.total_bytes);
	const estimate = toNumber(record.total_bytes_estimate);
	return {
		status: toStatus(record.status),
		downloadedBytes: toNumber(record.downloaded_bytes),
		totalBytes: total ?? estimate,
		totalIsEstimate: total === null && estimate !== null,
		speed: toNumber(record.speed),
		eta: toNumber(record.eta),
		elapsed: toNumber(record.elapsed),
		fragmentIndex: toNumber(record.fragment_index),
		fragmentCount: toNumber(record.fragment_count),
	};
}

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

export function formatBytes(bytes: number): string {
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < UNITS.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(2)} ${UNITS[unit]}`;
}

function formatDuration(seconds: number): string {
	const total = Math.round(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const pad = (n: number) => String(n).padStart(2, '0');
	return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 画面に出す進捗の文。数値だけから組み立てるため、パスや URL は含まない */
export function formatProgress(progress: RecordingProgress): string | null {
	const parts: string[] = [];
	const { downloadedBytes, totalBytes } = progress;
	// 推定の総量を超えたときは割合が意味を持たないため、取得済みのサイズだけを出す
	const overEstimate =
		progress.totalIsEstimate &&
		totalBytes !== null &&
		downloadedBytes !== null &&
		downloadedBytes > totalBytes;
	if (downloadedBytes !== null && totalBytes !== null && totalBytes > 0 && !overEstimate) {
		const percent = Math.min(100, (downloadedBytes / totalBytes) * 100);
		const approx = progress.totalIsEstimate ? '約 ' : '';
		parts.push(
			`${percent.toFixed(1)}%（${formatBytes(downloadedBytes)} / ${approx}${formatBytes(totalBytes)}）`,
		);
	} else if (downloadedBytes !== null) {
		parts.push(formatBytes(downloadedBytes));
	}
	if (progress.speed !== null) parts.push(`${formatBytes(progress.speed)}/s`);
	if (progress.eta !== null) parts.push(`残り ${formatDuration(progress.eta)}`);
	if (progress.fragmentIndex !== null) {
		parts.push(`断片 ${progress.fragmentIndex}/${progress.fragmentCount ?? '?'}`);
	}
	if (parts.length === 0) return null;
	return parts.join(' · ');
}

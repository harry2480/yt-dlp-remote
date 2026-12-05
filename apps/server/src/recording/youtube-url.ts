/**
 * YouTube URL の検証と正規化（要件定義 FR-001、§15.5、§15.6）。
 * 入力 URL は動画 ID の抽出にだけ使い、録画処理には ID から再構築した URL を渡す。
 */

const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

const WATCH_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const SHORT_HOSTS = new Set(['youtu.be', 'www.youtu.be']);

type YouTubeUrlError = 'invalid_url' | 'unsupported_host' | 'unsupported_path' | 'invalid_video_id';

type YouTubeUrlResult =
	| { ok: true; videoId: string; url: string }
	| { ok: false; error: YouTubeUrlError };

export function isValidVideoId(value: string): boolean {
	return VIDEO_ID_PATTERN.test(value);
}

/** 動画 ID から録画処理に使う正規 URL を作る。ID は検証済みであること。 */
export function buildCanonicalWatchUrl(videoId: string): string {
	if (!isValidVideoId(videoId)) {
		throw new Error('動画IDの形式が不正です');
	}
	return `https://www.youtube.com/watch?v=${videoId}`;
}

function parseInput(input: string): URL | null {
	const trimmed = input.trim();
	if (trimmed === '' || /\s/.test(trimmed)) {
		return null;
	}
	const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
	try {
		return new URL(withScheme);
	} catch {
		return null;
	}
}

function extractCandidateId(url: URL): string | YouTubeUrlError {
	const host = url.hostname.toLowerCase();
	const segments = url.pathname.split('/').filter((s) => s !== '');

	if (SHORT_HOSTS.has(host)) {
		// youtu.be/<ID>（YouTube アプリの共有 URL を含む）
		return segments.length === 1 && segments[0] ? segments[0] : 'unsupported_path';
	}

	if (WATCH_HOSTS.has(host)) {
		if (segments.length === 1 && segments[0] === 'watch') {
			// プレイリスト付きでも動画 ID のみを使う。v が無い URL（プレイリスト専用など）は拒否する。
			const ids = url.searchParams.getAll('v');
			return ids.length === 1 && ids[0] ? ids[0] : 'unsupported_path';
		}
		if (segments.length === 2 && segments[0] === 'live' && segments[1]) {
			return segments[1];
		}
		return 'unsupported_path';
	}

	return 'unsupported_host';
}

/** 対応形式の YouTube URL から動画 ID を取り出し、正規 URL を返す。 */
export function normalizeYouTubeUrl(input: string): YouTubeUrlResult {
	const url = parseInput(input);
	if (!url) {
		return { ok: false, error: 'invalid_url' };
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		return { ok: false, error: 'invalid_url' };
	}
	// 認証情報や独自ポートを含む URL は正規の共有 URL ではないため受け付けない
	if (url.username !== '' || url.password !== '' || url.port !== '') {
		return { ok: false, error: 'invalid_url' };
	}

	const candidate = extractCandidateId(url);
	if (candidate === 'unsupported_host' || candidate === 'unsupported_path') {
		return { ok: false, error: candidate };
	}
	if (!isValidVideoId(candidate)) {
		return { ok: false, error: 'invalid_video_id' };
	}
	return { ok: true, videoId: candidate, url: buildCanonicalWatchUrl(candidate) };
}

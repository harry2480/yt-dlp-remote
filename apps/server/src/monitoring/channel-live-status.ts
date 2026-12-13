import path from 'node:path';
import { YOUTUBE_CHANNEL_ID_PATTERN } from '@app/shared';
import { maskString } from '../logging/mask';
import { summarizeStderr } from '../recording/exit-classifier';
import { buildCanonicalWatchUrl, isValidVideoId } from '../recording/youtube-url';

/**
 * チャンネルの配信状態の確認（要件定義 FR-014、§15.5、§15.6）。
 * yt-dlp の起動引数の組み立てと、出力（JSON）の解釈を、プロセスの起動から切り離した純粋な関数にする。
 *
 * 【未検証】実際の yt-dlp に `https://www.youtube.com/channel/<ID>/live` を渡したときの出力は、実機で確かめていない（#58）。
 * yt-dlp の公式の仕様と実装に合わせて、次のように扱う。
 * - 配信中なら、配信中の動画の情報（live_status が is_live）を 1 件の JSON で出す
 * - 配信が無ければ「The channel is not currently live」のエラーで終わる（UserNotLive）
 * - 配信予定の枠なら live_status が is_upcoming の JSON を出す（--ignore-no-formats-error で形式が無いエラーを抑える）。
 *   エラーで終わった場合も、メッセージから配信予定と判断する
 * - /live が 1 本の動画に解決されず、ライブの一覧（playlist）を返すチャンネルがある
 *   （yt-dlp の youtube/_tab.py のテスト「Channel with a real live tab」）。一覧の先頭から上限件数までの
 *   配信中の動画を候補にし、候補ごとに動画の URL でもう一度確かめる（一覧の項目には公開範囲やチャンネル ID が無いため）
 */

/** チャンネルの配信状態の確認で、配信中の動画が見つからなかった理由 */
export type NotLiveReason =
	/** 配信していない */
	| 'offline'
	/** 配信予定の枠（対象にしない） */
	| 'upcoming'
	/** 公開でない（メンバー限定・限定公開など。対象にしない） */
	| 'not_public'
	/** 別のチャンネルの動画が返った（対象にしない） */
	| 'other_channel';

export type LiveStream = {
	videoId: string;
	title: string | null;
	channelName: string | null;
};

export type ChannelCheckErrorCode =
	| 'spawn_failed'
	| 'timeout'
	| 'output_too_large'
	| 'ytdlp_failed'
	| 'invalid_output';

/**
 * 確認の結果。streams は録画の対象になる配信（同時に複数の配信がありうる）。
 * 対象が無いときは reason にその理由を入れる
 */
export type ChannelCheckResult =
	| { ok: true; streams: LiveStream[]; reason: NotLiveReason | null }
	| { ok: false; code: ChannelCheckErrorCode; detail: string | null };

/** チャンネルの /live の解釈。ライブの一覧が返ったときは、動画の URL で確かめ直す候補を返す */
type ChannelPageInterpretation = ChannelCheckResult | { ok: true; candidates: string[] };

/** ライブの一覧のうち、先頭から調べる項目の数 */
export const MAX_LIVE_LIST_ENTRIES = 10;
/** 一覧から見つけた配信中の候補のうち、動画の URL で確かめ直す数の上限（過剰なアクセスを避ける） */
export const MAX_LIVE_CANDIDATES = 3;

/** 確認の時間の上限。これを過ぎたら確認プロセスを止めてエラーにする */
export const CHANNEL_CHECK_TIMEOUT_MS = 60_000;
/** yt-dlp の標準出力の上限。配信中の動画 1 件の JSON（形式の一覧を含む）が収まる大きさにする */
export const CHANNEL_CHECK_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** yt-dlp の通信のタイムアウト（秒） */
const SOCKET_TIMEOUT_SECONDS = '20';
const MAX_TEXT_LENGTH = 300;

/** 検証したチャンネル ID から、配信の確認に使う URL を組み立てる（§15.6。利用者の入力した URL は使わない） */
export function buildChannelLiveUrl(youtubeChannelId: string): string {
	if (!YOUTUBE_CHANNEL_ID_PATTERN.test(youtubeChannelId)) {
		throw new Error('チャンネル ID の形式が正しくありません');
	}
	return `https://www.youtube.com/channel/${youtubeChannelId}/live`;
}

function jsonCommand(executablePath: string, url: string): { file: string; args: string[] } {
	if (!path.isAbsolute(executablePath) || /[\r\n\0]/.test(executablePath)) {
		throw new Error('yt-dlp の実行ファイルは絶対パスで指定してください');
	}
	return {
		file: executablePath,
		args: [
			'--ignore-config',
			'--no-playlist',
			'--flat-playlist',
			'--dump-single-json',
			'--skip-download',
			'--ignore-no-formats-error',
			'--no-warnings',
			'--socket-timeout',
			SOCKET_TIMEOUT_SECONDS,
			// URL の前でオプションの解釈を終わらせる
			'--',
			url,
		],
	};
}

/**
 * 配信の確認に使う yt-dlp の起動コマンド（§15.5）。引数はすべて固定値と検証済みの値から配列で作る。
 * - --ignore-config：利用者の既存の設定の影響を受けない
 * - --dump-single-json：結果を 1 件の JSON で出す（ダウンロードしない）
 * - --flat-playlist：ライブの一覧が返った場合に、一覧の各動画を取りに行かない（過剰なアクセスを避ける）
 * - --ignore-no-formats-error：配信予定の枠で形式が無くても JSON を出させ、live_status で判断する
 */
export function buildChannelCheckCommand(options: {
	executablePath: string;
	youtubeChannelId: string;
}): { file: string; args: string[] } {
	return jsonCommand(options.executablePath, buildChannelLiveUrl(options.youtubeChannelId));
}

/** ライブの一覧から見つけた候補を、検証済みの動画 ID から組み立てた URL で確かめるコマンド（引数の決まりは同じ） */
export function buildVideoCheckCommand(options: { executablePath: string; videoId: string }): {
	file: string;
	args: string[];
} {
	return jsonCommand(options.executablePath, buildCanonicalWatchUrl(options.videoId));
}

/** 配信していないときの yt-dlp のエラー（UserNotLive）。【未検証】文言は yt-dlp の実装に合わせた */
const NOT_LIVE_PATTERN = /not currently live/i;
/** 配信予定の枠のときの yt-dlp のエラー。【未検証】文言は yt-dlp の実装に合わせた */
const UPCOMING_PATTERN = /live event will begin|premieres in|will begin in/i;

function text(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed === '' ? null : trimmed.slice(0, MAX_TEXT_LENGTH);
}

/** エラーの要約。秘密情報を含みうる値をマスクし、長さを切る（last_error とログに使う） */
function summarizeCheckError(stderr: string): string | null {
	const summary = summarizeStderr(stderr);
	return summary ? maskString(summary).slice(0, MAX_TEXT_LENGTH) : null;
}

type CommandOutput = { exitCode: number | null; stdout: string; stderr: string };

const notLive = (reason: NotLiveReason): ChannelCheckResult => ({ ok: true, streams: [], reason });

/** 正常に終わった出力の JSON を読む。読めなければ null */
function parseInfo(stdout: string): Record<string, unknown> | null {
	let info: unknown;
	try {
		info = JSON.parse(stdout);
	} catch {
		return null;
	}
	return info && typeof info === 'object' && !Array.isArray(info)
		? (info as Record<string, unknown>)
		: null;
}

function isLiveInfo(info: Record<string, unknown>): boolean {
	const liveStatus = typeof info.live_status === 'string' ? info.live_status : null;
	return liveStatus === null ? info.is_live === true : liveStatus === 'is_live';
}

/** チャンネルの /live を問い合わせた yt-dlp の終了コードと出力から、配信状態を判断する */
export function interpretChannelCheck(
	output: CommandOutput,
	youtubeChannelId: string,
): ChannelPageInterpretation {
	if (output.exitCode !== 0) {
		if (NOT_LIVE_PATTERN.test(output.stderr)) return notLive('offline');
		if (UPCOMING_PATTERN.test(output.stderr)) return notLive('upcoming');
		return { ok: false, code: 'ytdlp_failed', detail: summarizeCheckError(output.stderr) };
	}
	const info = parseInfo(output.stdout);
	if (!info) return { ok: false, code: 'invalid_output', detail: null };
	if (info._type === 'playlist' || Array.isArray(info.entries)) {
		return { ok: true, candidates: liveCandidates(info.entries) };
	}
	return interpretVideoInfo(info, youtubeChannelId, { requireChannelId: false });
}

/**
 * ライブの一覧（--flat-playlist の項目）から、配信中の動画の ID を先頭から集める。
 * 調べるのは先頭の MAX_LIVE_LIST_ENTRIES 件、返すのは MAX_LIVE_CANDIDATES 件まで
 */
export function liveCandidates(entries: unknown): string[] {
	if (!Array.isArray(entries)) return [];
	const candidates: string[] = [];
	for (const entry of entries.slice(0, MAX_LIVE_LIST_ENTRIES)) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
		const item = entry as Record<string, unknown>;
		const id = typeof item.id === 'string' ? item.id : '';
		if (!isValidVideoId(id) || !isLiveInfo(item) || candidates.includes(id)) continue;
		candidates.push(id);
		if (candidates.length >= MAX_LIVE_CANDIDATES) break;
	}
	return candidates;
}

/**
 * 一覧から見つけた候補を動画の URL で問い合わせた結果を判断する。
 * 一覧からたどった動画は、チャンネル ID が監視しているチャンネルと一致することまで確かめる
 */
export function interpretVideoCheck(
	output: CommandOutput,
	youtubeChannelId: string,
): ChannelCheckResult {
	if (output.exitCode !== 0) {
		if (UPCOMING_PATTERN.test(output.stderr)) return notLive('upcoming');
		return { ok: false, code: 'ytdlp_failed', detail: summarizeCheckError(output.stderr) };
	}
	const info = parseInfo(output.stdout);
	if (!info || info._type === 'playlist' || Array.isArray(info.entries)) {
		return { ok: false, code: 'invalid_output', detail: null };
	}
	return interpretVideoInfo(info, youtubeChannelId, { requireChannelId: true });
}

function interpretVideoInfo(
	info: Record<string, unknown>,
	youtubeChannelId: string,
	options: { requireChannelId: boolean },
): ChannelCheckResult {
	const videoId = typeof info.id === 'string' ? info.id : '';
	if (!isValidVideoId(videoId)) return { ok: false, code: 'invalid_output', detail: null };

	if (info.live_status === 'is_upcoming') return notLive('upcoming');
	if (!isLiveInfo(info)) return notLive('offline');

	const channelId = typeof info.channel_id === 'string' ? info.channel_id : null;
	if ((channelId !== null || options.requireChannelId) && channelId !== youtubeChannelId) {
		return notLive('other_channel');
	}
	// 公開の配信だけを対象にする。公開範囲が分からないものも対象にしない（FR-014）
	if (info.availability !== 'public') return notLive('not_public');

	return {
		ok: true,
		streams: [
			{
				videoId,
				title: text(info.title) ?? text(info.fulltitle),
				channelName: text(info.channel) ?? text(info.uploader),
			},
		],
		reason: null,
	};
}

/** 配信が終わったことを示す live_status。配信後の処理中（post_live）とアーカイブ化済み（was_live）、通常の動画（not_live） */
const ENDED_LIVE_STATUSES = new Set(['post_live', 'was_live', 'not_live']);

/**
 * 録画プロセスが異常終了したときに、配信がすでに終わっているかを動画の URL で問い合わせた結果を判断する（§7.5）。
 * 終わっていれば true、配信中・配信予定なら false。確かめられなければ null（呼び出し側は従来どおり再試行する）
 */
export function interpretStreamEndCheck(output: CommandOutput): boolean | null {
	if (output.exitCode !== 0) return UPCOMING_PATTERN.test(output.stderr) ? false : null;
	const info = parseInfo(output.stdout);
	if (!info || info._type === 'playlist' || Array.isArray(info.entries)) return null;
	const liveStatus = typeof info.live_status === 'string' ? info.live_status : null;
	if (liveStatus === null) return null;
	if (ENDED_LIVE_STATUSES.has(liveStatus)) return true;
	return liveStatus === 'is_live' || liveStatus === 'is_upcoming' ? false : null;
}

/** last_error に保存する文言。yt-dlp の出力の要約はマスクして付ける */
export function describeCheckError(result: { code: ChannelCheckErrorCode; detail: string | null }) {
	const base: Record<ChannelCheckErrorCode, string> = {
		spawn_failed: 'yt-dlp を起動できませんでした',
		timeout: '配信状態の確認が時間内に終わりませんでした',
		output_too_large: 'yt-dlp の出力が大きすぎるため、確認を打ち切りました',
		ytdlp_failed: 'yt-dlp で配信状態を確認できませんでした',
		invalid_output: 'yt-dlp の出力を解釈できませんでした',
	};
	const message = base[result.code];
	return result.detail ? `${message}: ${result.detail}`.slice(0, 500) : message;
}

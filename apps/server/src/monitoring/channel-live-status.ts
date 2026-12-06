import path from 'node:path';
import { YOUTUBE_CHANNEL_ID_PATTERN } from '@app/shared';
import { maskString } from '../logging/mask';
import { summarizeStderr } from '../recording/exit-classifier';
import { isValidVideoId } from '../recording/youtube-url';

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

export type ChannelCheckResult =
	| { ok: true; live: LiveStream }
	| { ok: true; live: null; reason: NotLiveReason }
	| { ok: false; code: ChannelCheckErrorCode; detail: string | null };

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

/**
 * 配信の確認に使う yt-dlp の起動コマンド（§15.5）。引数はすべて固定値と検証済みの値から配列で作る。
 * - --ignore-config：利用者の既存の設定の影響を受けない
 * - --dump-single-json：結果を 1 件の JSON で出す（ダウンロードしない）
 * - --flat-playlist：配信中の動画に解決できずチャンネルの一覧が返った場合に、各動画を取りに行かない（過剰なアクセスを避ける）
 * - --ignore-no-formats-error：配信予定の枠で形式が無くても JSON を出させ、live_status で判断する
 */
export function buildChannelCheckCommand(options: {
	executablePath: string;
	youtubeChannelId: string;
}): { file: string; args: string[] } {
	if (!path.isAbsolute(options.executablePath) || /[\r\n\0]/.test(options.executablePath)) {
		throw new Error('yt-dlp の実行ファイルは絶対パスで指定してください');
	}
	const url = buildChannelLiveUrl(options.youtubeChannelId);
	return {
		file: options.executablePath,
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

/** yt-dlp の終了コードと出力から、配信状態を判断する */
export function interpretChannelCheck(
	output: { exitCode: number | null; stdout: string; stderr: string },
	youtubeChannelId: string,
): ChannelCheckResult {
	if (output.exitCode !== 0) {
		if (NOT_LIVE_PATTERN.test(output.stderr)) return { ok: true, live: null, reason: 'offline' };
		if (UPCOMING_PATTERN.test(output.stderr)) return { ok: true, live: null, reason: 'upcoming' };
		return { ok: false, code: 'ytdlp_failed', detail: summarizeCheckError(output.stderr) };
	}
	let info: unknown;
	try {
		info = JSON.parse(output.stdout);
	} catch {
		return { ok: false, code: 'invalid_output', detail: null };
	}
	if (!info || typeof info !== 'object' || Array.isArray(info)) {
		return { ok: false, code: 'invalid_output', detail: null };
	}
	return interpretVideoInfo(info as Record<string, unknown>, youtubeChannelId);
}

function interpretVideoInfo(
	info: Record<string, unknown>,
	youtubeChannelId: string,
): ChannelCheckResult {
	// 配信中の動画に解決できず、チャンネルの一覧（プレイリスト）が返った
	if (info._type === 'playlist' || Array.isArray(info.entries)) {
		return { ok: true, live: null, reason: 'offline' };
	}
	const videoId = typeof info.id === 'string' ? info.id : '';
	if (!isValidVideoId(videoId)) return { ok: false, code: 'invalid_output', detail: null };

	const liveStatus = typeof info.live_status === 'string' ? info.live_status : null;
	if (liveStatus === 'is_upcoming') return { ok: true, live: null, reason: 'upcoming' };
	const isLive = liveStatus === null ? info.is_live === true : liveStatus === 'is_live';
	if (!isLive) return { ok: true, live: null, reason: 'offline' };

	if (typeof info.channel_id === 'string' && info.channel_id !== youtubeChannelId) {
		return { ok: true, live: null, reason: 'other_channel' };
	}
	// 公開の配信だけを対象にする。公開範囲が分からないものも対象にしない（FR-014）
	if (info.availability !== 'public') return { ok: true, live: null, reason: 'not_public' };

	return {
		ok: true,
		live: {
			videoId,
			title: text(info.title) ?? text(info.fulltitle),
			channelName: text(info.channel) ?? text(info.uploader),
		},
	};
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

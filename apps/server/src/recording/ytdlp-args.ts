import path from 'node:path';
import type { RecordingQuality } from '@app/shared';
import { YTDLP_PROGRESS_TEMPLATE } from './progress';
import { isAudioOnly, toYtDlpFormat } from './quality';
import { buildCanonicalWatchUrl } from './youtube-url';

/**
 * yt-dlp の起動コマンドを組み立てる（要件定義 §7.1、§15.5）。
 * 引数はすべてサーバー側で決めた固定値と検証済みの値から作り、配列で返す。
 * 利用者の入力を文字列として連結しない。
 */

export type YtDlpCommandOptions = {
	/** 設定で固定された yt-dlp の絶対パス */
	executablePath: string;
	/**
	 * yt-dlp が結合に使う FFmpeg の絶対パス（LIVEKEEPER_FFMPEG_PATH）。--ffmpeg-location で渡し、PATH から探させない。
	 * 未設定なら付けない（yt-dlp は絞った PATH から探す）
	 */
	ffmpegPath?: string;
	/** 検証済みの動画 ID */
	videoId: string;
	quality: RecordingQuality;
	liveFromStart: boolean;
	/** 配信開始を yt-dlp の待機機能で待つ（FR-003） */
	waitForLive?: boolean;
	/** サーバーが生成した出力パスのテンプレート（絶対パス） */
	outputTemplate: string;
};

type SpawnCommand = {
	file: string;
	args: string[];
};

/**
 * 音声以外では、MP4 に格納できる場合は MP4、できない場合は MKV で結合する（§7.7）。
 * yt-dlp は `/` 区切りの候補を先頭から順に、選択した形式のコーデックと照合して決める。
 */
const MERGE_OUTPUT_FORMAT = 'mp4/mkv';

/**
 * 同じ解像度・フレームレートの候補では、H.264 の映像と AAC の音声を優先する（§7.7）。
 * 優先しないと yt-dlp は VP9・AV1 と Opus を選びがちで、MP4 に格納できず MKV になり、スマホのブラウザで再生できない。
 * 解像度とフレームレートを先に比べるため、H.264 を選ぶために画質を下げることはない
 */
const FORMAT_SORT = 'res,fps,vcodec:h264,acodec:aac';

/**
 * 配信開始を待つ間に yt-dlp が確認する間隔（秒、最小-最大）。
 * 【未検証】実際の配信予定枠での待機の挙動は実機で確かめていない（#58）
 */
const WAIT_FOR_VIDEO_INTERVAL = '30-120';

/**
 * 情報の取得（配信の断片一覧の更新を含む）に失敗したときの再試行の回数と間隔。
 * `--live-from-start` の長時間の録画で `ERROR: Did not get any data blocks` により映像・音声の取得が止まる不具合が
 * yt-dlp 側に残っており（yt-dlp #15516）、再試行を増やして間隔を空けると起きにくくなったという報告がある。
 * 間隔は 2 秒から倍々で最大 60 秒にし、YouTube への短時間の集中を避ける。
 * 【未検証】この設定で上記のエラーが減るかは実機で確かめていない
 */
const EXTRACTOR_RETRIES = '5';
const EXTRACTOR_RETRY_SLEEP = 'extractor:exp=2:60';
/** 断片の取得の再試行（既定で 10 回）の間隔。既定では間隔を空けずに続けて取り直す */
const FRAGMENT_RETRY_SLEEP = 'fragment:exp=1:10';

function assertAbsolutePath(value: string, label: string): void {
	if (!path.isAbsolute(value) || /[\r\n\0]/.test(value)) {
		throw new Error(`${label}は絶対パスで指定してください`);
	}
}

export function buildYtDlpCommand(options: YtDlpCommandOptions): SpawnCommand {
	assertAbsolutePath(options.executablePath, 'yt-dlp の実行ファイル');
	assertAbsolutePath(options.outputTemplate, '出力先');
	const url = buildCanonicalWatchUrl(options.videoId);

	const args = [
		'--ignore-config',
		// 利用者のプラグイン（~/.yt-dlp-plugins、Python パッケージなど）を読み込ませない。
		// --ignore-config では止まらない。このオプションは yt-dlp 2025.03.21 以降で使える（docs/security.md §5）
		'--no-plugin-dirs',
		'--no-playlist',
		'--newline',
		// 進捗を JSON の 1 行で出させ、通常の端末向けの出力に頼らない（§7.4）
		'--progress-template',
		YTDLP_PROGRESS_TEMPLATE,
		'--no-overwrites',
		'--extractor-retries',
		EXTRACTOR_RETRIES,
		'--retry-sleep',
		EXTRACTOR_RETRY_SLEEP,
		'--retry-sleep',
		FRAGMENT_RETRY_SLEEP,
	];
	if (options.ffmpegPath !== undefined) {
		assertAbsolutePath(options.ffmpegPath, 'FFmpeg の実行ファイル');
		args.push('--ffmpeg-location', options.ffmpegPath);
	}
	if (options.liveFromStart) {
		args.push('--live-from-start');
	}
	if (options.waitForLive) {
		// 配信開始まで yt-dlp が待つ。確認の間隔を空けて、過剰なアクセスを避ける（FR-003）
		args.push('--wait-for-video', WAIT_FOR_VIDEO_INTERVAL);
	}
	args.push('-f', toYtDlpFormat(options.quality));
	if (!isAudioOnly(options.quality)) {
		args.push('-S', FORMAT_SORT);
		args.push('--merge-output-format', MERGE_OUTPUT_FORMAT);
	}
	args.push('-o', options.outputTemplate);
	// URL の前でオプションの解釈を終わらせる
	args.push('--', url);

	return { file: options.executablePath, args };
}

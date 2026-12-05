#!/usr/bin/env node
// 模擬録画エンジン（要件定義 §24.5）。yt-dlp と同じ引数を受け取り、実際の YouTube へはアクセスしない。
// 動作は環境変数で指定する。
//   MOCK_YTDLP_SCENARIO: normal | delayed-start | crash | network-error | long | ignore-sigint | silent
//     silent: 進捗行（[download]）を出さずにファイルを書き、正常終了する
//     fragments: 断片ファイル（.f137.mp4.part-FragN）を残して異常終了する
//     never-live: --wait-for-video を受け取ったら配信開始を待ち続ける（止められるまで終わらない）
//     auth-required: ログインを求められて終了コード 1 で終わる
//     unmerged: 結合前の形式別のファイル（.f137.mp4 と .f140.m4a）だけを残して正常終了する
//     flaky: 1 回目の試行だけ動画を書いてからネットワークエラーで終了し、2 回目以降は正常終了する
//   --progress-template があれば、進捗を [progress] {JSON} の行で出す（なければ [download] N bytes）
//   MOCK_YTDLP_DURATION_MS: normal での録画時間（既定 200）
//   MOCK_YTDLP_DELAY_MS: delayed-start での配信開始までの待機（既定 200）
//   MOCK_YTDLP_ARGS_LOG: 受け取った引数を JSON で書き出すファイル
import { appendFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const scenario = process.env.MOCK_YTDLP_SCENARIO ?? 'normal';
const durationMs = Number(process.env.MOCK_YTDLP_DURATION_MS ?? 200);
const delayMs = Number(process.env.MOCK_YTDLP_DELAY_MS ?? 200);

if (process.env.MOCK_YTDLP_ARGS_LOG) {
	writeFileSync(process.env.MOCK_YTDLP_ARGS_LOG, JSON.stringify(args));
}

const separator = args.indexOf('--');
if (!args.includes('--ignore-config') || separator === -1 || separator !== args.length - 2) {
	process.stderr.write('ERROR: mock: 必須の引数がありません\n');
	process.exit(2);
}
const url = args[separator + 1];
const videoId = new URL(url).searchParams.get('v');
const template = args[args.indexOf('-o') + 1];
const outputPath = template.replace('%(id)s', videoId).replace('%(ext)s', 'mp4');

// --progress-template を受け取ったら、yt-dlp と同じく構造化した進捗行（[progress] {JSON}）を出す
const structuredProgress = args.includes('--progress-template');
function writeProgress(bytes) {
	if (structuredProgress) {
		const progress = {
			status: 'downloading',
			downloaded_bytes: bytes,
			total_bytes: null,
			total_bytes_estimate: null,
			speed: 51200,
			eta: null,
			elapsed: bytes / 51200,
			fragment_index: bytes / 1024,
			fragment_count: null,
		};
		process.stdout.write(`[progress] ${JSON.stringify(progress)}\n`);
	} else {
		process.stdout.write(`[download] ${bytes} bytes\n`);
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let progressTimer;

function startRecording(partial = false) {
	const path = partial ? `${outputPath}.part` : outputPath;
	writeFileSync(path, '');
	process.stdout.write(`[download] Destination: ${path}\n`);
	let bytes = 0;
	progressTimer = setInterval(() => {
		bytes += 1024;
		appendFileSync(path, Buffer.alloc(1024));
		writeProgress(bytes);
	}, 20);
}

function finish(code) {
	clearInterval(progressTimer);
	process.exit(code);
}

if (scenario === 'never-live' || scenario === 'never-live-flaky') {
	// 配信が始まらないまま待機し続ける。止められたら何も書かずに終わる
	process.on('SIGINT', () => process.exit(1));
} else if (scenario === 'ignore-sigint') {
	process.on('SIGINT', () => process.stdout.write('[mock] SIGINT を無視します\n'));
} else {
	process.on('SIGINT', () => {
		process.stdout.write('[download] Interrupted by user\n');
		finish(0);
	});
}

process.stdout.write(`[youtube] Extracting URL: ${url}\n`);

switch (scenario) {
	case 'normal':
		startRecording();
		await sleep(durationMs);
		finish(0);
		break;
	case 'delayed-start':
		process.stdout.write('[wait] Waiting for the live stream to start\n');
		await sleep(delayMs);
		startRecording();
		await sleep(durationMs);
		finish(0);
		break;
	case 'crash':
		startRecording(true);
		await sleep(50);
		process.stderr.write('ERROR: mock: 録画プロセスが異常終了しました\n');
		finish(1);
		break;
	case 'network-error':
		startRecording(true);
		await sleep(50);
		process.stderr.write(
			'ERROR: Unable to download: HTTP Error 503: Service Unavailable (network)\n',
		);
		finish(1);
		break;
	case 'unmerged':
		// 停止などで yt-dlp が結合しなかった形式別のファイル（映像 .f137.mp4 と音声 .f140.m4a）を残す
		writeFileSync(outputPath.replace(/\.mp4$/, '.f137.mp4'), Buffer.alloc(2048));
		writeFileSync(outputPath.replace(/\.mp4$/, '.f140.m4a'), Buffer.alloc(1024));
		process.stdout.write('[download] 100% of 2.00KiB\n');
		await sleep(50);
		finish(0);
		break;
	case 'never-live-flaky':
		// 1 回目の試行は待機中にネットワークエラーで終わり、2 回目以降は配信が始まらないまま待ち続ける
		if (outputPath.includes('/attempt-1/')) {
			process.stdout.write('[wait] Waiting for the live stream to start\n');
			await sleep(50);
			process.stderr.write('ERROR: Unable to download: HTTP Error 503 (network)\n');
			process.exit(1);
		}
		process.stdout.write('[wait] Waiting for the live stream to start\n');
		setInterval(() => {}, 1_000);
		break;
	case 'never-live':
		if (!args.includes('--wait-for-video')) {
			process.stderr.write('ERROR: mock: This live event will begin in a few moments\n');
			process.exit(1);
		}
		process.stdout.write('[wait] Waiting for the live stream to start\n');
		setInterval(() => {}, 1_000);
		break;
	case 'auth-required':
		process.stderr.write(
			'ERROR: [youtube] mock: Sign in to confirm your age. This video may be inappropriate for some users.\n',
		);
		process.exit(1);
		break;
	case 'silent':
		writeFileSync(outputPath, Buffer.alloc(2048));
		await sleep(50);
		finish(0);
		break;
	case 'fragments':
		for (const n of [1, 2]) {
			writeFileSync(outputPath.replace(/\.mp4$/, `.f137.mp4.part-Frag${n}`), Buffer.alloc(512));
		}
		process.stdout.write('[download] Downloading fragment 2\n');
		await sleep(50);
		process.stderr.write('ERROR: mock: 断片の取得中に異常終了しました\n');
		finish(1);
		break;
	case 'flaky':
		if (outputPath.includes('/attempt-1/')) {
			writeFileSync(outputPath, Buffer.alloc(1024));
			process.stdout.write('[download] 1024 bytes\n');
			await sleep(50);
			process.stderr.write('ERROR: Unable to download: HTTP Error 503 (network)\n');
			finish(1);
		} else {
			startRecording();
			await sleep(100);
			finish(0);
		}
		break;
	case 'long':
	case 'ignore-sigint':
		startRecording();
		setInterval(() => {}, 1_000);
		break;
	default:
		process.stderr.write(`ERROR: mock: 未知のシナリオ ${scenario}\n`);
		process.exit(2);
}

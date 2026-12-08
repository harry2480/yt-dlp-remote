#!/usr/bin/env node
// 模擬録画エンジン（要件定義 §24.5）。yt-dlp と同じ引数を受け取り、実際の YouTube へはアクセスしない。
// 動作は環境変数で指定する。
//   MOCK_YTDLP_SCENARIO: normal | delayed-start | crash | network-error | long | ignore-sigint | silent
//     silent: 進捗行（[download]）を出さずにファイルを書き、正常終了する
//     fragments: 断片ファイル（.f137.mp4.part-FragN）を残して異常終了する
//     never-live: --wait-for-video を受け取ったら配信開始を待ち続ける（止められるまで終わらない）
//     auth-required: ログインを求められて終了コード 1 で終わる
//     unmerged: 結合前の形式別のファイル（.f137.mp4 と .f140.m4a）だけを残して正常終了する
//     unmerged-partial: --live-from-start の録画のように、映像と音声の部分ファイル（.f399.mp4.part と .f140.mp4.part）を
//       書き続け、SIGINT を無視する（SIGKILL で止められるまで終わらない。docs/testing.md §3.2）
//     flaky: 1 回目の試行だけ動画を書いてからネットワークエラーで終了し、2 回目以降は正常終了する
//   --progress-template があれば、進捗を [progress] {JSON} の行で出す（なければ [download] N bytes）
//   MOCK_YTDLP_DURATION_MS: normal での録画時間（既定 200）
//   MOCK_YTDLP_DELAY_MS: delayed-start での配信開始までの待機（既定 200）
//   MOCK_YTDLP_ARGS_LOG: 受け取った引数を JSON で書き出すファイル
//   MOCK_YTDLP_ARGS_HISTORY: 起動のたびに、受け取った引数を JSON の 1 行で追記するファイル（再試行の引数を比べる）
//   --dump-single-json を受け取ったら、チャンネルの配信状態の確認として動く（checkChannel を参照）
import { appendFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const scenario = process.env.MOCK_YTDLP_SCENARIO ?? 'normal';
const durationMs = Number(process.env.MOCK_YTDLP_DURATION_MS ?? 200);
const delayMs = Number(process.env.MOCK_YTDLP_DELAY_MS ?? 200);

if (process.env.MOCK_YTDLP_ARGS_LOG) {
	writeFileSync(process.env.MOCK_YTDLP_ARGS_LOG, JSON.stringify(args));
}
if (process.env.MOCK_YTDLP_ARGS_HISTORY) {
	appendFileSync(process.env.MOCK_YTDLP_ARGS_HISTORY, `${JSON.stringify(args)}\n`);
}

const separator = args.indexOf('--');
if (!args.includes('--ignore-config') || separator === -1 || separator !== args.length - 2) {
	process.stderr.write('ERROR: mock: 必須の引数がありません\n');
	process.exit(2);
}
const url = args[separator + 1];

// チャンネルの配信状態の確認（--dump-single-json、FR-014）。録画はせず、状態に応じた JSON かエラーを出して終わる
if (args.includes('--dump-single-json')) {
	await checkChannel(url);
}

/**
 * MOCK_YTDLP_CHANNELS_FILE の JSON（チャンネル ID → 状態）を確認のたびに読む。状態は
 *   { state: 'live' | 'upcoming' | 'members' | 'other-channel', videoId, title }
 *   | { state: 'offline' | 'upcoming-error' | 'error' | 'secret-error' | 'hang' | 'huge' | 'invalid' }
 *   | { state: 'live-list', entries: [{ id, live_status }], videos: { 動画 ID: { state, title } } }
 * live-list は /live がライブの一覧を返すチャンネル。一覧の動画を動画の URL で確かめると、videos の状態で答える。
 * 登録の無いチャンネルは offline。MOCK_YTDLP_CHANNEL_LOG があれば、確認の開始と終了を 1 行ずつ追記する
 */
async function checkChannel(channelUrl) {
	const { readFileSync } = await import('node:fs');
	const file = process.env.MOCK_YTDLP_CHANNELS_FILE;
	const states = file ? JSON.parse(readFileSync(file, 'utf8')) : {};
	const channelMatch = /^https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})\/live$/.exec(
		channelUrl,
	);
	const videoMatch = /^https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})$/.exec(channelUrl);
	if (!channelMatch && !videoMatch) {
		process.stderr.write('ERROR: mock: チャンネルか動画の URL ではありません\n');
		process.exit(2);
	}
	let channelId;
	let entry;
	if (channelMatch) {
		channelId = channelMatch[1];
		entry = states[channelId] ?? { state: 'offline' };
	} else {
		// ライブの一覧（live-list）の videos に書いた動画を、動画の URL で確かめる
		const videoId = videoMatch[1];
		const owner = Object.entries(states).find(([, value]) => value.videos?.[videoId]);
		channelId = owner?.[0] ?? 'UCunknown000000000000000';
		entry = owner ? { ...owner[1].videos[videoId], videoId } : { state: 'error' };
		if (process.env.MOCK_YTDLP_CHANNEL_LOG) {
			appendFileSync(process.env.MOCK_YTDLP_CHANNEL_LOG, `video ${videoId}\n`);
		}
	}
	const log = (line) => {
		if (process.env.MOCK_YTDLP_CHANNEL_LOG && channelMatch) {
			appendFileSync(process.env.MOCK_YTDLP_CHANNEL_LOG, `${line} ${channelId}\n`);
		}
	};
	log('start');
	// 並行して確認していないかをテストで確かめられるよう、少し時間をかける
	await new Promise((resolve) =>
		setTimeout(resolve, Number(process.env.MOCK_YTDLP_CHANNEL_DELAY_MS ?? 20)),
	);
	const video = (overrides) => ({
		id: entry.videoId,
		title: entry.title,
		channel: 'Mock Channel',
		channel_id: channelId,
		live_status: 'is_live',
		is_live: true,
		availability: 'public',
		formats: [],
		...overrides,
	});
	const done = (code, stdout, stderr) => {
		if (stdout) process.stdout.write(stdout);
		if (stderr) process.stderr.write(stderr);
		log('end');
		process.exit(code);
	};
	switch (entry.state) {
		case 'live':
			return done(0, JSON.stringify(video({})));
		case 'live-list':
			return done(0, JSON.stringify({ _type: 'playlist', id: channelId, entries: entry.entries }));
		case 'upcoming':
			return done(0, JSON.stringify(video({ live_status: 'is_upcoming', is_live: false })));
		case 'members':
			return done(0, JSON.stringify(video({ availability: 'subscriber_only' })));
		case 'other-channel':
			return done(0, JSON.stringify(video({ channel_id: 'UCzzzzzzzzzzzzzzzzzzzzzz' })));
		case 'upcoming-error':
			return done(
				1,
				'',
				`ERROR: [youtube] ${entry.videoId}: This live event will begin in 3 hours.\n`,
			);
		case 'error':
			return done(1, '', 'ERROR: [youtube:tab] HTTP Error 429: Too Many Requests\n');
		case 'secret-error':
			return done(1, '', 'ERROR: request failed: https://example.com/?token=SECRETVALUE123\n');
		case 'invalid':
			return done(0, 'not json');
		case 'huge':
			// 書き終えてから終わる（process.exit はパイプへの書き込みを待たない）
			process.stdout.write('x'.repeat(4 * 1024 * 1024), () => done(0, ''));
			await new Promise(() => undefined);
			return;
		case 'hang':
			setInterval(() => undefined, 1_000);
			await new Promise(() => undefined);
			return;
		default:
			return done(1, '', `ERROR: [youtube:tab] ${channelId}: The channel is not currently live\n`);
	}
}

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
	// 配信が始まらないまま待機し続ける。実際の yt-dlp と同じく、待機中の SIGINT では終わらずに
	// 配信を確かめ直す（`[wait] Interrupted by user`）。SIGTERM は既定の動作どおり何も書かずに終わる
	process.on('SIGINT', () => process.stdout.write('[wait] Interrupted by user\n'));
} else if (scenario === 'merged-then-error' || scenario === 'merged-then-crash') {
	// 実際の yt-dlp と同じく、配信の最初から取得している途中の SIGINT は終了コード 1 で終わる
	process.on('SIGINT', () => {
		process.stderr.write('ERROR: Interrupted by user\n');
		finish(1);
	});
} else if (scenario === 'ignore-sigint' || scenario === 'unmerged-partial') {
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
	case 'unmerged-partial': {
		// 実際の yt-dlp と同じく、形式ごとに部分ファイルと再開用の .ytdl を作り、映像と音声を並行して書き足す
		const video = outputPath.replace(/\.mp4$/, '.f399.mp4.part');
		const audio = outputPath.replace(/\.mp4$/, '.f140.mp4.part');
		for (const file of [video, audio]) {
			writeFileSync(file, '');
			writeFileSync(file.replace(/\.part$/, '.ytdl'), '{}');
			process.stdout.write(`[download] Destination: ${file.replace(/\.part$/, '')}\n`);
		}
		let bytes = 0;
		progressTimer = setInterval(() => {
			bytes += 1024;
			appendFileSync(video, Buffer.alloc(768));
			appendFileSync(audio, Buffer.alloc(256));
			writeProgress(bytes);
		}, 20);
		break;
	}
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
	case 'merged-then-error':
	case 'merged-then-crash':
		// 1 回目の試行は結合済みの動画を書き終えた後に失敗する（実機の `Did not get any data blocks`。testing.md §3.5）。
		// 2 回目以降は映像の部分ファイルだけを書き続ける（音声はまだ取得していない）。
		// merged-then-crash は 2 回目もファイルを残さずに失敗する
		if (outputPath.includes('/attempt-1/')) {
			writeFileSync(outputPath, Buffer.alloc(2048));
			writeProgress(2048);
			await sleep(50);
			process.stderr.write('ERROR: Did not get any data blocks\n');
			finish(1);
		} else if (scenario === 'merged-then-crash') {
			writeProgress(1024);
			await sleep(50);
			process.stderr.write('ERROR: mock: 録画プロセスが異常終了しました\n');
			finish(1);
		} else {
			const video = outputPath.replace(/\.mp4$/, '.f303.webm.part');
			writeFileSync(video, '');
			let bytes = 0;
			progressTimer = setInterval(() => {
				bytes += 1024;
				appendFileSync(video, Buffer.alloc(1024));
				writeProgress(bytes);
			}, 20);
			setInterval(() => {}, 1_000);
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

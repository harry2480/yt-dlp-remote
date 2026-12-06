import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { existsSync, readdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { type Container, chooseContainer } from './container';
import { toolEnv } from './engine';

/**
 * 録画後の処理（要件定義 §7.7、§FR-007 手順6）。
 * - FFprobe でファイルの読み取り可能性を検証し、コーデックと長さを取り出す
 * - 録画の停止などで yt-dlp が結合しなかった形式別のファイル（`<動画ID>.f137.mp4` と `<動画ID>.f140.m4a` など）を、
 *   FFmpeg で再エンコードせずに（`-c copy`）結合する。書きかけの部分ファイル（`<動画ID>.f399.mp4.part` など）も対象にする。
 *   `--live-from-start` の録画は SIGINT で止まらず SIGKILL で終わるため、映像と音声が部分ファイルのまま残る（#143）
 *
 * 元のファイルは削除しない（§7.6、§7.7）。結合先が既にあれば上書きしない（`-n`）。
 * FFmpeg・FFprobe は shell を使わず、固定の絶対パスで起動する（§15.5）。
 *
 * 実機では、`--live-from-start` の録画を止めたときに残った映像（AV1）と音声（AAC）の部分ファイルを、
 * 同じ引数の FFmpeg で結合して再生できることを確かめた（docs/testing.md §3.2）。
 * 【未検証】部分ファイルでない形式別のファイルだけが残る条件は、実機で確かめていない（#58）。
 */

export type ProbeResult =
	| {
			ok: true;
			formatName: string | null;
			videoCodec: string | null;
			audioCodec: string | null;
			durationSeconds: number | null;
	  }
	| { ok: false; reason: string };

type MergeResult =
	| { status: 'not_needed' }
	| { status: 'merged'; outputPath: string; sourcePaths: string[] }
	| { status: 'skipped'; reason: string; sourcePaths: string[] };

export type MediaPostProcessor = {
	/** signal が中断されたら子プロセスを止め、{ ok: false } を返す */
	probe(filePath: string, signal?: AbortSignal): Promise<ProbeResult>;
	/** 試行のディレクトリに、結合されずに残った形式別のファイルがあれば結合する */
	mergeLeftoverFormats(
		directory: string,
		videoId: string,
		signal?: AbortSignal,
	): Promise<MergeResult>;
};

type SpawnFunction = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

type MediaPostProcessorOptions = {
	ffmpegPath: string;
	ffprobePath: string;
	/** 1 回の FFprobe・FFmpeg の実行に許す時間（既定 FFprobe 60 秒、FFmpeg 30 分） */
	probeTimeoutMs?: number;
	mergeTimeoutMs?: number;
	/** 保存先の空き容量（バイト）。結合の前に、作業に足りるかを確かめる */
	availableBytes: (directory: string) => number;
	spawn?: SpawnFunction;
	/** 子プロセスに追加する環境変数（模擬の FFmpeg・FFprobe の動作指定など） */
	env?: Record<string, string>;
};

/** 結合に必要な空き容量の見積もり（元ファイルの合計に対する倍率） */
const MERGE_SPACE_FACTOR = 1.1;

/**
 * 形式別のファイル名（yt-dlp が結合前に作る `<動画ID>.f<format_id>.<拡張子>`）と、その部分ファイル（末尾が `.part`）。
 * format_id には `137-1`・`140-drc` のような接尾辞が付くことがある。
 * 断片ファイル（`.part-FragN`）は含まない。1 つ目のグループは形式 ID、2 つ目は部分ファイルの印
 */
function formatFilePattern(videoId: string): RegExp {
	return new RegExp(
		`^${escapeVideoId(videoId)}\\.f(\\d+(?:-[0-9a-z]+)?)\\.(?:mp4|m4a|webm|mkv)(\\.part)?$`,
	);
}

/** 結合済みのファイル名（出力テンプレート `<動画ID>.<拡張子>` どおり） */
function mergedFilePattern(videoId: string): RegExp {
	return new RegExp(`^${escapeVideoId(videoId)}\\.(?:mp4|mkv|m4a|webm)$`);
}

/** 検証済みの動画 ID（英数字・`-`・`_`）を正規表現に埋め込めるようにする */
function escapeVideoId(videoId: string): string {
	return videoId.replace(/[-_]/g, (c) => `\\${c}`);
}

/** FFprobe の JSON 出力を解析する。読み取れるストリームが 1 つも無ければ失敗とする */
export function parseProbeOutput(stdout: string): ProbeResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return { ok: false, reason: 'FFprobe の出力を解析できませんでした' };
	}
	if (typeof parsed !== 'object' || parsed === null) {
		return { ok: false, reason: 'FFprobe の出力を解析できませんでした' };
	}
	const { streams, format } = parsed as {
		streams?: { codec_type?: unknown; codec_name?: unknown }[];
		format?: { format_name?: unknown; duration?: unknown };
	};
	const list = Array.isArray(streams) ? streams : [];
	const codecOf = (type: string) => {
		const stream = list.find((s) => s.codec_type === type && typeof s.codec_name === 'string');
		return (stream?.codec_name as string | undefined) ?? null;
	};
	const videoCodec = codecOf('video');
	const audioCodec = codecOf('audio');
	if (videoCodec === null && audioCodec === null) {
		return { ok: false, reason: '映像・音声のストリームがありません' };
	}
	const duration = Number(format?.duration);
	return {
		ok: true,
		formatName: typeof format?.format_name === 'string' ? format.format_name : null,
		videoCodec,
		audioCodec,
		durationSeconds: Number.isFinite(duration) && duration >= 0 ? Math.round(duration) : null,
	};
}

export function ffprobeArgs(filePath: string): string[] {
	return [
		'-v',
		'error',
		'-show_entries',
		'format=format_name,duration:stream=codec_type,codec_name',
		'-of',
		'json',
		'-i',
		filePath,
	];
}

export function ffmpegMergeArgs(
	videoPath: string,
	audioPath: string,
	outputPath: string,
	container: Container,
): string[] {
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'error',
		// 既存のファイルは上書きしない
		'-n',
		'-i',
		videoPath,
		'-i',
		audioPath,
		'-map',
		'0:v:0',
		'-map',
		'1:a:0',
		// 再エンコードしない（§7.7）
		'-c',
		'copy',
		...(container === 'mp4' ? ['-movflags', '+faststart'] : []),
		outputPath,
	];
}

type RunResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };

const OUTPUT_LIMIT = 64_000;

function run(
	spawn: SpawnFunction,
	env: Record<string, string>,
	file: string,
	args: string[],
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<RunResult> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve({ exitCode: null, stdout: '', stderr: '中断しました', timedOut: false });
			return;
		}
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		let child: ChildProcess;
		try {
			child = spawn(file, args, {
				shell: false,
				stdio: ['ignore', 'pipe', 'pipe'],
				env,
			});
		} catch {
			resolve({ exitCode: null, stdout, stderr: '起動できませんでした', timedOut });
			return;
		}
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill('SIGKILL');
		}, timeoutMs);
		// サーバーの終了処理では、後処理の子プロセスを止めてから DB を閉じる
		const abort = () => child.kill('SIGKILL');
		signal?.addEventListener('abort', abort, { once: true });
		child.stdout?.on('data', (chunk: Buffer) => {
			if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString();
		});
		child.stderr?.on('data', (chunk: Buffer) => {
			stderr = (stderr + chunk.toString()).slice(-4_000);
		});
		child.once('error', () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', abort);
			resolve({ exitCode: null, stdout, stderr: '起動できませんでした', timedOut });
		});
		child.once('close', (exitCode) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', abort);
			resolve({ exitCode, stdout, stderr, timedOut });
		});
	});
}

export function createMediaPostProcessor(options: MediaPostProcessorOptions): MediaPostProcessor {
	const spawn = options.spawn ?? nodeSpawn;
	// PATH は設定した FFmpeg・FFprobe のディレクトリと /usr/bin・/bin に絞る（§15.5）
	const env = { ...toolEnv([options.ffmpegPath, options.ffprobePath]), ...options.env };
	const probeTimeoutMs = options.probeTimeoutMs ?? 60_000;
	const mergeTimeoutMs = options.mergeTimeoutMs ?? 30 * 60_000;
	for (const [label, value] of [
		['FFmpeg', options.ffmpegPath],
		['FFprobe', options.ffprobePath],
	] as const) {
		if (!path.isAbsolute(value))
			throw new Error(`${label} の実行ファイルは絶対パスで指定してください`);
	}

	async function probe(filePath: string, signal?: AbortSignal): Promise<ProbeResult> {
		const result = await run(
			spawn,
			env,
			options.ffprobePath,
			ffprobeArgs(filePath),
			probeTimeoutMs,
			signal,
		);
		if (result.timedOut) return { ok: false, reason: 'FFprobe が時間内に終わりませんでした' };
		if (result.exitCode !== 0)
			return { ok: false, reason: 'FFprobe がファイルを読み取れませんでした' };
		return parseProbeOutput(result.stdout);
	}

	async function mergeLeftoverFormats(
		directory: string,
		videoId: string,
		signal?: AbortSignal,
	): Promise<MergeResult> {
		if (!existsSync(directory)) return { status: 'not_needed' };
		const names = readdirSync(directory);
		// yt-dlp が結合を終えた（出力テンプレートどおりのファイルがある）なら何もしない
		const merged = mergedFilePattern(videoId);
		if (names.some((name) => merged.test(name))) return { status: 'not_needed' };
		const pattern = formatFilePattern(videoId);
		const candidates = names
			.map((name) => ({ name, match: pattern.exec(name) }))
			.filter(
				(candidate): candidate is { name: string; match: RegExpExecArray } =>
					candidate.match !== null,
			)
			.map(({ name, match }) => ({
				path: path.join(directory, name),
				formatId: match[1] ?? '',
				partial: match[2] !== undefined,
			}))
			.filter((file) => statSync(file.path).isFile() && statSync(file.path).size > 0);
		// 同じ形式に完成したファイルがあれば、部分ファイルは使わない。完成したファイルを先に調べる
		const completedFormats = new Set(
			candidates.filter((file) => !file.partial).map((file) => file.formatId),
		);
		const sources = candidates
			.filter((file) => !file.partial || !completedFormats.has(file.formatId))
			.sort((a, b) => Number(a.partial) - Number(b.partial) || a.path.localeCompare(b.path))
			.map((file) => file.path);
		if (sources.length < 2) return { status: 'not_needed' };

		const skip = (reason: string): MergeResult => ({
			status: 'skipped',
			reason,
			sourcePaths: sources,
		});
		// どのファイルが映像・音声かは FFprobe で調べる
		let video: { path: string; codec: string } | undefined;
		let audio: { path: string; codec: string } | undefined;
		for (const source of sources) {
			const probed = await probe(source, signal);
			if (!probed.ok) continue;
			if (!video && probed.videoCodec !== null && probed.audioCodec === null) {
				video = { path: source, codec: probed.videoCodec };
			} else if (!audio && probed.videoCodec === null && probed.audioCodec !== null) {
				audio = { path: source, codec: probed.audioCodec };
			}
		}
		if (!video || !audio) return skip('結合する映像と音声のファイルがそろっていません');

		const required = (statSync(video.path).size + statSync(audio.path).size) * MERGE_SPACE_FACTOR;
		if (options.availableBytes(directory) < required) {
			return skip('結合に必要な空き容量が足りないため、元のファイルを残しました');
		}
		const container = chooseContainer({ videoCodec: video.codec, audioCodec: audio.codec });
		const outputPath = path.join(directory, `${videoId}.${container}`);
		if (existsSync(outputPath)) return skip('結合先のファイルが既にあります');
		const result = await run(
			spawn,
			env,
			options.ffmpegPath,
			ffmpegMergeArgs(video.path, audio.path, outputPath, container),
			mergeTimeoutMs,
			signal,
		);
		if (result.timedOut || result.exitCode !== 0 || !existsSync(outputPath)) {
			// 途中まで書かれた結合結果を完成した動画と取り違えないよう、部分ファイルの名前に変える（削除しない）
			// 結合先は起動前に無かったことを確かめているため、ここにあるのは今回の FFmpeg が書いたもの
			if (existsSync(outputPath)) {
				renameSync(outputPath, uniquePartPath(outputPath));
			}
			return skip('FFmpeg での結合に失敗したため、元のファイルを残しました');
		}
		return { status: 'merged', outputPath, sourcePaths: sources };
	}

	return { probe, mergeLeftoverFormats };
}

/** 既存のファイルと重ならない部分ファイルの名前（例: <動画ID>.mp4.merge-failed-2.part） */
function uniquePartPath(outputPath: string): string {
	for (let n = 1; ; n += 1) {
		const candidate = `${outputPath}.merge-failed-${n}.part`;
		if (!existsSync(candidate)) return candidate;
	}
}

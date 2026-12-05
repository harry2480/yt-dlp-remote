import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { RecordingQuality } from '@app/shared';
import { buildYtDlpCommand } from './ytdlp-args';

/**
 * 録画エンジンのインターフェースと、子プロセスとして yt-dlp を起動する実装（要件定義 §7.1、§7.2、§20.3）。
 * テストでは実行ファイルを模擬録画エンジンに差し替える（§24.5）。
 */

export type RecordingSpec = {
	recordingId: string;
	videoId: string;
	quality: RecordingQuality;
	liveFromStart: boolean;
	/** 配信開始を yt-dlp の待機機能で待つ（FR-003） */
	waitForLive: boolean;
	/** サーバーが生成した出力パスのテンプレート（絶対パス） */
	outputTemplate: string;
	/** 作業ディレクトリ（絶対パス） */
	workingDirectory: string;
};

export type RecordingExit = {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	/** 標準エラー出力の末尾（原因判定用。ログ出力時はマスキングされる） */
	stderrTail: string;
};

export type RecordingProcess = {
	/** 起動に失敗した場合は null */
	pid: number | null;
	/** 実際の録画（ダウンロード）が始まったら呼ばれる */
	onRecordingStarted(listener: () => void): void;
	/** 進捗行。解析に失敗しても録画は継続する（§7.4） */
	onProgress(listener: (line: string) => void): void;
	/** プロセスグループへシグナルを送る */
	signal(signal: 'SIGINT' | 'SIGKILL'): void;
	/** 終了を待つ */
	exited: Promise<RecordingExit>;
};

export type RecordingEngine = {
	start(spec: RecordingSpec): RecordingProcess;
};

type SpawnFunction = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

type SpawnRecordingEngineOptions = {
	/** 設定で固定された yt-dlp の絶対パス */
	executablePath: string;
	/** テスト用の差し替え */
	spawn?: SpawnFunction;
	/** 子プロセスに追加する環境変数（模擬録画エンジンの動作指定など） */
	env?: Record<string, string>;
};

const STDERR_TAIL_LIMIT = 4_000;

/**
 * 子プロセスへ引き継ぐ環境変数。サーバーの秘密情報（セッション鍵、Webhook URL など）を
 * yt-dlp に渡さないよう、動作に必要なものだけを許可する（§15）。
 */
const INHERITED_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ'] as const;

/** 子プロセスへ引き継ぐ環境変数（許可リスト）。秘密情報を含みうる変数は渡さない */
export function inheritedEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of INHERITED_ENV_KEYS) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

/** yt-dlp がダウンロードを始めたことを示す出力（通常の出力か、構造化した進捗行） */
const DOWNLOAD_STARTED = /^\[(?:download|progress)\]/;

export function createSpawnRecordingEngine(options: SpawnRecordingEngineOptions): RecordingEngine {
	const spawn = options.spawn ?? nodeSpawn;
	return {
		start(spec) {
			const command = buildYtDlpCommand({
				executablePath: options.executablePath,
				videoId: spec.videoId,
				quality: spec.quality,
				liveFromStart: spec.liveFromStart,
				waitForLive: spec.waitForLive,
				outputTemplate: spec.outputTemplate,
			});
			const child = spawn(command.file, command.args, {
				shell: false,
				// 独立したプロセスグループにして、停止時に子孫（FFmpeg など）へまとめてシグナルを送る
				detached: true,
				cwd: spec.workingDirectory,
				stdio: ['ignore', 'pipe', 'pipe'],
				env: { ...inheritedEnv(), ...options.env },
			});
			return wrapChildProcess(child);
		},
	};
}

function wrapChildProcess(child: ChildProcess): RecordingProcess {
	const startedListeners: (() => void)[] = [];
	const progressListeners: ((line: string) => void)[] = [];
	let recordingStarted = false;
	let stderrTail = '';

	const exited = new Promise<RecordingExit>((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (exitCode, signal) => {
			resolve({ exitCode, signal, stderrTail });
		});
	});

	if (child.stdout) {
		createInterface({ input: child.stdout }).on('line', (line) => {
			if (!recordingStarted && DOWNLOAD_STARTED.test(line)) {
				recordingStarted = true;
				for (const listener of startedListeners) listener();
			}
			for (const listener of progressListeners) listener(line);
		});
	}
	child.stderr?.on('data', (chunk: Buffer) => {
		stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_LIMIT);
	});

	if (child.pid === undefined) {
		// spawn に失敗した場合は error イベントで exited が reject される
		exited.catch(() => undefined);
	}

	return {
		pid: child.pid ?? null,
		onRecordingStarted: (listener) => {
			if (recordingStarted) listener();
			else startedListeners.push(listener);
		},
		onProgress: (listener) => {
			progressListeners.push(listener);
		},
		signal: (signal) => {
			if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
			try {
				// detached で起動したため PID = プロセスグループ ID
				process.kill(-child.pid, signal);
			} catch {
				// 既に終了している
			}
		},
		exited,
	};
}

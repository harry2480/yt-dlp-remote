import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { inheritedEnv } from '../recording/engine';
import {
	buildChannelCheckCommand,
	buildVideoCheckCommand,
	CHANNEL_CHECK_MAX_OUTPUT_BYTES,
	CHANNEL_CHECK_TIMEOUT_MS,
	type ChannelCheckResult,
	interpretChannelCheck,
	interpretStreamEndCheck,
	interpretVideoCheck,
	type LiveStream,
	type NotLiveReason,
} from './channel-live-status';

/**
 * チャンネルの配信状態を確かめるインターフェースと、yt-dlp を子プロセスとして起動する実装（要件定義 FR-014、§15.5）。
 * テストでは実行ファイルを模擬録画エンジン（test/fixtures/mock-ytdlp.mjs）に差し替える。実 YouTube にはアクセスしない。
 * - シェルを介さず（shell: false）、設定で固定した絶対パスの yt-dlp を起動する
 * - 環境変数は録画処理と同じ許可リストだけを引き継ぐ
 * - 時間の上限と出力の大きさの上限を超えたら、子プロセスを止めてエラーにする
 * - 中止（サーバーの停止）の合図を受けたら、子プロセスを止めて aborted を返す
 * - /live がライブの一覧を返したときは、候補の動画を 1 件ずつ順に、同じ決まりで問い合わせ直す
 */

type ChannelCheckOutcome = ChannelCheckResult | { ok: false; code: 'aborted'; detail: null };

export type ChannelLiveChecker = {
	check(youtubeChannelId: string, signal: AbortSignal): Promise<ChannelCheckOutcome>;
};

/**
 * 動画の配信がすでに終わっているかの確認（§7.5）。録画プロセスが異常終了したときに、再試行の前に 1 回だけ使う。
 * 終わっていれば true、配信中・配信予定なら false、確かめられなければ null
 */
export type StreamEndChecker = {
	hasStreamEnded(videoId: string, signal: AbortSignal): Promise<boolean | null>;
};

type SpawnFunction = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

type YtDlpChannelCheckerOptions = {
	/** 設定で固定された yt-dlp の絶対パス */
	executablePath: string;
	timeoutMs?: number;
	maxOutputBytes?: number;
	/** 子プロセスに追加する環境変数（模擬エンジンの動作指定など） */
	env?: Record<string, string>;
	/** テスト用の差し替え */
	spawn?: SpawnFunction;
};

const STDERR_TAIL_LIMIT = 4_000;

type Aborted = { ok: false; code: 'aborted'; detail: null };
type StoppedOutcome =
	| Aborted
	| { ok: false; code: 'spawn_failed' | 'timeout' | 'output_too_large'; detail: null };
type CommandOutput = { exitCode: number | null; stdout: string; stderr: string };

export function createYtDlpChannelChecker(
	options: YtDlpChannelCheckerOptions,
): ChannelLiveChecker & StreamEndChecker {
	const spawn = options.spawn ?? nodeSpawn;
	const timeoutMs = options.timeoutMs ?? CHANNEL_CHECK_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? CHANNEL_CHECK_MAX_OUTPUT_BYTES;

	/** yt-dlp を 1 回起動し、出力を集める。止めた・起動できなかったときはその結果を返す */
	function run(
		command: { file: string; args: string[] },
		signal: AbortSignal,
	): Promise<CommandOutput | StoppedOutcome> {
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve({ ok: false, code: 'aborted', detail: null });
				return;
			}
			let child: ChildProcess;
			try {
				child = spawn(command.file, command.args, {
					shell: false,
					stdio: ['ignore', 'pipe', 'pipe'],
					env: { ...inheritedEnv(), ...options.env },
				});
			} catch {
				resolve({ ok: false, code: 'spawn_failed', detail: null });
				return;
			}

			// 中止・時間切れ・出力の上限で止めたときの結果。子プロセスが終わってから返す（止めたプロセスを残さない）
			let stopped: StoppedOutcome | undefined;
			let settled = false;
			const chunks: Buffer[] = [];
			let size = 0;
			let stderr = '';
			const settle = (outcome: CommandOutput | StoppedOutcome) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal.removeEventListener('abort', onAbort);
				resolve(outcome);
			};
			const stop = (outcome: StoppedOutcome) => {
				if (stopped || settled) return;
				stopped = outcome;
				clearTimeout(timer);
				if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
			};
			const onAbort = () => stop({ ok: false, code: 'aborted', detail: null });
			signal.addEventListener('abort', onAbort, { once: true });
			const timer = setTimeout(() => stop({ ok: false, code: 'timeout', detail: null }), timeoutMs);

			child.stdout?.on('data', (chunk: Buffer) => {
				if (stopped) return;
				size += chunk.length;
				if (size > maxOutputBytes) {
					chunks.length = 0;
					stop({ ok: false, code: 'output_too_large', detail: null });
					return;
				}
				chunks.push(chunk);
			});
			child.stderr?.on('data', (chunk: Buffer) => {
				stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_LIMIT);
			});
			child.once('error', () =>
				settle(stopped ?? { ok: false, code: 'spawn_failed', detail: null }),
			);
			child.once('close', (exitCode) =>
				settle(stopped ?? { exitCode, stdout: Buffer.concat(chunks).toString('utf8'), stderr }),
			);
		});
	}

	/** ライブの一覧から見つけた候補を、1 件ずつ順に動画の URL で確かめる */
	async function verifyCandidates(
		youtubeChannelId: string,
		videoIds: string[],
		signal: AbortSignal,
	): Promise<ChannelCheckOutcome> {
		const streams: LiveStream[] = [];
		let reason: NotLiveReason = 'offline';
		let failure: ChannelCheckResult | undefined;
		for (const videoId of videoIds) {
			const output = await run(
				buildVideoCheckCommand({ executablePath: options.executablePath, videoId }),
				signal,
			);
			if ('ok' in output) {
				if (output.code === 'aborted') return output;
				failure ??= output;
				continue;
			}
			const result = interpretVideoCheck(output, youtubeChannelId);
			if (!result.ok) failure ??= result;
			else if (result.streams.length > 0) streams.push(...result.streams);
			else if (result.reason) reason = result.reason;
		}
		if (streams.length > 0) return { ok: true, streams, reason: null };
		// 確かめられなかった候補があれば、配信を見落とした可能性があるためエラーとして記録する
		return failure ?? { ok: true, streams: [], reason };
	}

	return {
		async check(youtubeChannelId, signal) {
			const output = await run(
				buildChannelCheckCommand({ executablePath: options.executablePath, youtubeChannelId }),
				signal,
			);
			if ('ok' in output) return output;
			const result = interpretChannelCheck(output, youtubeChannelId);
			if (!('candidates' in result)) return result;
			if (result.candidates.length === 0) return { ok: true, streams: [], reason: 'offline' };
			return verifyCandidates(youtubeChannelId, result.candidates, signal);
		},
		async hasStreamEnded(videoId, signal) {
			const output = await run(
				buildVideoCheckCommand({ executablePath: options.executablePath, videoId }),
				signal,
			);
			if ('ok' in output) return null;
			return interpretStreamEndCheck(output);
		},
	};
}

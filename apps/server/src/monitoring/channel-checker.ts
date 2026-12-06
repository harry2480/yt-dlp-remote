import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { inheritedEnv } from '../recording/engine';
import {
	buildChannelCheckCommand,
	CHANNEL_CHECK_MAX_OUTPUT_BYTES,
	CHANNEL_CHECK_TIMEOUT_MS,
	type ChannelCheckResult,
	interpretChannelCheck,
} from './channel-live-status';

/**
 * チャンネルの配信状態を確かめるインターフェースと、yt-dlp を子プロセスとして起動する実装（要件定義 FR-014、§15.5）。
 * テストでは実行ファイルを模擬録画エンジン（test/fixtures/mock-ytdlp.mjs）に差し替える。実 YouTube にはアクセスしない。
 * - シェルを介さず（shell: false）、設定で固定した絶対パスの yt-dlp を起動する
 * - 環境変数は録画処理と同じ許可リストだけを引き継ぐ
 * - 時間の上限と出力の大きさの上限を超えたら、子プロセスを止めてエラーにする
 * - 中止（サーバーの停止）の合図を受けたら、子プロセスを止めて aborted を返す
 */

export type ChannelCheckOutcome = ChannelCheckResult | { ok: false; code: 'aborted'; detail: null };

export type ChannelLiveChecker = {
	check(youtubeChannelId: string, signal: AbortSignal): Promise<ChannelCheckOutcome>;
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

export function createYtDlpChannelChecker(options: YtDlpChannelCheckerOptions): ChannelLiveChecker {
	const spawn = options.spawn ?? nodeSpawn;
	const timeoutMs = options.timeoutMs ?? CHANNEL_CHECK_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? CHANNEL_CHECK_MAX_OUTPUT_BYTES;

	return {
		check(youtubeChannelId, signal) {
			const command = buildChannelCheckCommand({
				executablePath: options.executablePath,
				youtubeChannelId,
			});
			return new Promise<ChannelCheckOutcome>((resolve) => {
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
				let stopped: ChannelCheckOutcome | undefined;
				let settled = false;
				const chunks: Buffer[] = [];
				let size = 0;
				let stderr = '';
				const settle = (outcome: ChannelCheckOutcome) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal.removeEventListener('abort', onAbort);
					resolve(outcome);
				};
				const stop = (outcome: ChannelCheckOutcome) => {
					if (stopped || settled) return;
					stopped = outcome;
					clearTimeout(timer);
					if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
				};
				const onAbort = () => stop({ ok: false, code: 'aborted', detail: null });
				signal.addEventListener('abort', onAbort, { once: true });
				const timer = setTimeout(
					() => stop({ ok: false, code: 'timeout', detail: null }),
					timeoutMs,
				);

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
					settle(
						stopped ??
							interpretChannelCheck(
								{ exitCode, stdout: Buffer.concat(chunks).toString('utf8'), stderr },
								youtubeChannelId,
							),
					),
				);
			});
		},
	};
}

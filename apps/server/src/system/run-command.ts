import { spawn } from 'node:child_process';
import { inheritedEnv } from '../recording/engine';

/**
 * 診断や状態確認のために、外部のコマンドを短時間だけ動かす。
 * - シェルを介さず（shell: false）、呼び出し側が絶対パスで指定した実行ファイルを起動する（CLAUDE.md）
 * - 環境変数は録画処理と同じ許可リストだけを引き継ぐ（プロキシの認証情報などは渡さない）
 * - 起動できない・時間切れ・出力が大きすぎるときは失敗として返し、例外を投げない
 */

export type CommandResult = { ok: boolean; stdout: string };

type RunCommandOptions = {
	env?: Record<string, string>;
	timeoutMs: number;
	maxBytes?: number;
};

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

export function runCommand(
	file: string,
	args: string[],
	options: RunCommandOptions,
): Promise<CommandResult> {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: CommandResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(file, args, {
				shell: false,
				env: { ...inheritedEnv(), LC_ALL: 'C', ...options.env },
				stdio: ['ignore', 'pipe', 'ignore'],
			});
		} catch {
			resolve({ ok: false, stdout: '' });
			return;
		}
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			finish({ ok: false, stdout: '' });
		}, options.timeoutMs);
		const chunks: Buffer[] = [];
		let size = 0;
		child.stdout?.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBytes) {
				child.kill('SIGKILL');
				finish({ ok: false, stdout: '' });
				return;
			}
			chunks.push(chunk);
		});
		child.on('error', () => finish({ ok: false, stdout: '' }));
		child.on('close', (code) =>
			finish({ ok: code === 0, stdout: Buffer.concat(chunks).toString('utf8') }),
		);
	});
}

import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * 再起動ループの抑制（要件定義 §16.1）を、実際にサーバーのプロセスを起動して確かめる。
 * LaunchAgent の plist と同じ形（node --import tsx src/main.ts、作業ディレクトリは apps/server）で起動する。
 * launchd 自体の再起動（KeepAlive・ThrottleInterval）は実機で確かめる（#58）
 */

const SERVER_DIR = path.resolve(import.meta.dirname, '../../..');

type Exit = { code: number | null; signal: NodeJS.Signals | null; stderr: string };

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			server.close(() => {
				if (address && typeof address === 'object') resolve(address.port);
				else reject(new Error('ポートを取得できませんでした'));
			});
		});
	});
}

describe('再起動ループの抑制（サーバーのプロセス）', () => {
	let root: string;
	let env: NodeJS.ProcessEnv;
	let child: ChildProcess | undefined;

	beforeEach(async () => {
		root = mkdtempSync(path.join(os.tmpdir(), 'livekeeper-restart-'));
		env = {
			PATH: process.env.PATH,
			HOME: root,
			LIVEKEEPER_DATA_DIR: path.join(root, 'data'),
			LIVEKEEPER_RECORDINGS_DIR: path.join(root, 'recordings'),
			LIVEKEEPER_PORT: String(await freePort()),
			LIVEKEEPER_YTDLP_PATH: '/nonexistent/yt-dlp',
		};
	});

	afterEach(() => {
		if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		child = undefined;
		rmSync(root, { recursive: true, force: true });
	});

	const runtime = () => path.join(root, 'data', 'runtime');
	const historyFile = () => path.join(runtime(), 'restart-history.json');
	const readHistory = () =>
		(JSON.parse(readFileSync(historyFile(), 'utf8')) as { starts: string[] }).starts;

	function start(): { exited: Promise<Exit> } {
		const proc = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
			cwd: SERVER_DIR,
			env,
			stdio: ['ignore', 'ignore', 'pipe'],
		});
		child = proc;
		let stderr = '';
		proc.stderr?.on('data', (chunk: Buffer) => {
			stderr += chunk.toString('utf8');
		});
		const exited = new Promise<Exit>((resolve) => {
			proc.once('exit', (code, signal) => resolve({ code, signal, stderr }));
		});
		return { exited };
	}

	async function waitForHealth(): Promise<void> {
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline) {
			try {
				const response = await fetch(`http://127.0.0.1:${env.LIVEKEEPER_PORT}/api/v1/health`);
				if (response.ok) return;
			} catch {
				// 起動を待つ
			}
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		throw new Error('サーバーが起動しませんでした');
	}

	function applicationLog(): string {
		const directory = path.join(root, 'data', 'logs', 'application');
		return readdirSync(directory)
			.map((name) => readFileSync(path.join(directory, name), 'utf8'))
			.join('');
	}

	it('直近 10 分間に 5 回異常終了していれば、理由をログに残して終了コード 0 で終わる', async () => {
		mkdirSync(runtime(), { recursive: true });
		const now = Date.now();
		const starts = [1, 2, 3, 4, 5].map((i) => new Date(now - i * 30_000).toISOString());
		writeFileSync(historyFile(), JSON.stringify({ starts }));

		const { exited } = start();
		const result = await exited;
		expect(result.code).toBe(0);
		expect(result.stderr).toContain('起動をやめます');
		const log = applicationLog();
		expect(log).toContain('"errorCode":"RESTART_LOOP_DETECTED"');
		expect(log).toContain('"abnormalExits":5');
		// 次に利用者が起動したときは通常どおり起動するよう、記録を消す
		expect(readHistory()).toEqual([]);
		// サーバーは起動していない（DB を作っていない）
		expect(() => readdirSync(path.join(root, 'data', 'database'))).toThrow();
	}, 30_000);

	it('ログを書けなくても、起動をやめる判定は変えない（再起動ループを止める）', async () => {
		mkdirSync(runtime(), { recursive: true });
		const now = Date.now();
		const starts = [1, 2, 3, 4, 5].map((i) => new Date(now - i * 30_000).toISOString());
		writeFileSync(historyFile(), JSON.stringify({ starts }));
		// ログの置き場所にファイルを置き、ディレクトリを作れないようにする
		const blocked = path.join(root, 'blocked-log');
		writeFileSync(blocked, '');
		env.LIVEKEEPER_LOG_DIR = blocked;

		const { exited } = start();
		const result = await exited;
		expect(result.code).toBe(0);
		expect(result.stderr).toContain('起動をやめます');
		expect(readHistory()).toEqual([]);
	}, 30_000);

	it('SIGTERM で正常に停止すると記録を消す（異常終了として数えない）', async () => {
		const { exited } = start();
		await waitForHealth();
		expect(readHistory()).toHaveLength(1);

		child?.kill('SIGTERM');
		const result = await exited;
		expect(result.code).toBe(0);
		expect(readHistory()).toEqual([]);
	}, 30_000);

	it('起動に失敗して異常終了したときは記録を残す', async () => {
		// 待受ポートを使えないようにして、起動を失敗させる
		env.LIVEKEEPER_PORT = '70000';
		const { exited } = start();
		const result = await exited;
		expect(result.code).toBe(1);
		expect(readHistory()).toHaveLength(1);

		const second = start();
		expect((await second.exited).code).toBe(1);
		expect(readHistory()).toHaveLength(2);
	}, 30_000);
});

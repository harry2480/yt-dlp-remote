// E2E 用にサーバーを起動する（docs/testing.md §5.2）。Playwright の webServer から呼ばれる。
// 本番の LaunchAgent と同じく `node --import tsx src/main.ts` で起動し、環境変数だけを差し替える。
//   - データ（DB・ログ）・録画の保存先・画面のビルド結果は、一時ディレクトリ（LIVEKEEPER_E2E_ROOT）に置く
//   - yt-dlp・FFmpeg・FFprobe は模擬（mock-tool.mjs）を呼ぶラッパーを絶対パスで指定する。実 YouTube へは接続しない
//   - 管理者パスワードは、本番と同じ CLI（set-admin-password --stdin）でテスト用の値を一時 DB に設定する
//   - 最低空き容量は、本番と同じ設定サービスで一時 DB に小さい値を書く（configure-settings.mjs）
// 終了の合図（SIGTERM・SIGINT）を受けたらサーバーを止め、一時ディレクトリを消す。
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const serverDir = path.join(repoRoot, 'apps', 'server');
const mockTool = fileURLToPath(new URL('mock-tool.mjs', import.meta.url));
const configureSettings = fileURLToPath(new URL('configure-settings.mjs', import.meta.url));

const root = process.env.LIVEKEEPER_E2E_ROOT;
const port = process.env.LIVEKEEPER_E2E_PORT;
const password = process.env.LIVEKEEPER_E2E_ADMIN_PASSWORD;
if (!root || !path.isAbsolute(root) || !port || !password) {
	process.stderr.write(
		'LIVEKEEPER_E2E_ROOT（絶対パス）・LIVEKEEPER_E2E_PORT・LIVEKEEPER_E2E_ADMIN_PASSWORD を指定してください（playwright.config.ts が設定します）\n',
	);
	process.exit(2);
}

const dirs = {
	data: path.join(root, 'data'),
	recordings: path.join(root, 'recordings'),
	web: path.join(root, 'web'),
	bin: path.join(root, 'bin'),
};

let child;
let stopping = false;

function cleanup() {
	rmSync(root, { recursive: true, force: true });
}

function fail(message) {
	process.stderr.write(`${message}\n`);
	cleanup();
	process.exit(1);
}

/**
 * 子プロセスを動かし、終了コード 0 で終わるのを待つ。stdin に渡す値があれば書き込む。
 * 出力は成功したときは捨て（ビルドの警告で E2E の出力を埋めない）、失敗したときだけ標準エラー出力に出す
 */
function run(command, args, options, input) {
	return new Promise((resolve, reject) => {
		const output = [];
		child = spawn(command, args, {
			...options,
			shell: false,
			stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
		});
		child.stdout.on('data', (chunk) => output.push(chunk));
		child.stderr.on('data', (chunk) => output.push(chunk));
		child.once('error', reject);
		child.once('close', (code, signal) => {
			child = undefined;
			if (code === 0) return resolve();
			process.stderr.write(Buffer.concat(output));
			reject(
				new Error(
					`${path.basename(command)} ${args.join(' ')} が失敗しました（${code ?? signal}）`,
				),
			);
		});
		if (input !== undefined) child.stdin.end(input);
	});
}

/** 模擬ツールを呼ぶラッパー。サーバーは子プロセスの PATH を実行ファイルのディレクトリと /usr/bin・/bin に絞るため、node も絶対パスで呼ぶ */
function writeToolWrapper(name) {
	const quote = (value) => {
		if (value.includes("'")) throw new Error(`パスに ' を含められません: ${value}`);
		return `'${value}'`;
	};
	const file = path.join(dirs.bin, name);
	writeFileSync(
		file,
		`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(mockTool)} ${name} "$@"\n`,
	);
	chmodSync(file, 0o755);
	return file;
}

// Playwright（gracefulShutdown）や端末の Ctrl+C は、合図をプロセスグループ全体に送る。子プロセスにも同じ合図が
// 直接届くため、ここからは転送しない（サーバーは 2 回目の SIGTERM で後片付けをせずに終わってしまう）。
// 子プロセスが終わるのを待ってから一時ディレクトリを消す
for (const signal of ['SIGTERM', 'SIGINT']) {
	process.on(signal, () => {
		stopping = true;
		if (!child) {
			cleanup();
			process.exit(0);
		}
	});
}

try {
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tools = {
		ytDlp: writeToolWrapper('yt-dlp'),
		ffmpeg: writeToolWrapper('ffmpeg'),
		ffprobe: writeToolWrapper('ffprobe'),
	};

	// 画面を一時ディレクトリへビルドする（apps/web/dist は、動いている本番が配信している可能性があるため触らない）
	await run(
		'pnpm',
		['--filter', 'web', 'exec', 'vite', 'build', '--outDir', dirs.web, '--emptyOutDir'],
		{
			cwd: repoRoot,
		},
	);

	const serverEnv = {
		PATH: process.env.PATH ?? '/usr/bin:/bin',
		HOME: process.env.HOME ?? root,
		TMPDIR: process.env.TMPDIR ?? '/tmp',
		LIVEKEEPER_DATA_DIR: dirs.data,
	};
	if (stopping) throw new Error('起動の途中で止められました');
	await run(
		process.execPath,
		['--import', 'tsx', 'src/cli/set-admin-password.ts', '--stdin'],
		{ cwd: serverDir, env: serverEnv },
		password,
	);
	if (stopping) throw new Error('起動の途中で止められました');
	// 最低空き容量などを E2E 向けにする（マイグレーションはパスワード設定の CLI で済んでいる）
	await run(process.execPath, ['--import', 'tsx', configureSettings], {
		cwd: serverDir,
		env: serverEnv,
	});
	if (stopping) throw new Error('起動の途中で止められました');

	child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
		cwd: serverDir,
		shell: false,
		stdio: ['ignore', 'inherit', 'inherit'],
		env: {
			...serverEnv,
			LIVEKEEPER_PORT: port,
			LIVEKEEPER_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
			LIVEKEEPER_RECORDINGS_DIR: dirs.recordings,
			LIVEKEEPER_WEB_DIR: dirs.web,
			LIVEKEEPER_YTDLP_PATH: tools.ytDlp,
			LIVEKEEPER_FFMPEG_PATH: tools.ffmpeg,
			LIVEKEEPER_FFPROBE_PATH: tools.ffprobe,
			// 録画ワーカーと /metadata/resolve が実 YouTube の oEmbed へ問い合わせないようにする
			LIVEKEEPER_METADATA_LOOKUP: 'off',
		},
	});
	child.once('error', (error) => fail(`サーバーを起動できませんでした: ${error.message}`));
	child.once('close', (code, signal) => {
		cleanup();
		process.exit(stopping ? 0 : (code ?? (signal ? 1 : 0)));
	});
} catch (error) {
	if (stopping) {
		cleanup();
		process.exit(0);
	}
	fail(error instanceof Error ? error.message : String(error));
}

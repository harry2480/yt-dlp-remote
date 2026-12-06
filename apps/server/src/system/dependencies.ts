import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { toolEnv } from '../recording/engine';

/**
 * 依存ツール（yt-dlp・FFmpeg・FFprobe）の情報（要件定義 §11.5、§12.8）。
 * 実行ファイルは絶対パスで固定し、シェルを介さずにバージョンだけを調べる（CLAUDE.md）。
 * 応答に含めるのはパスとバージョン行だけで、環境変数や設定ファイルの中身は返さない。
 */

const DEPENDENCY_NAMES = ['yt-dlp', 'ffmpeg', 'ffprobe'] as const;
type DependencyName = (typeof DEPENDENCY_NAMES)[number];

type DependencyPaths = Partial<Record<DependencyName, string>>;

type DependencyInfo = {
	name: DependencyName;
	/** 設定された実行ファイルの絶対パス。未設定なら null */
	path: string | null;
	/** バージョン。調べられなければ null */
	version: string | null;
	status: 'available' | 'not_configured' | 'unavailable';
	/** 管理しているもの。Homebrew で入れたものは Homebrew で更新する（§22.5）。パスが無ければ null */
	managedBy: 'homebrew' | 'other' | null;
	/** 更新のコマンド（Homebrew 管理のときだけ）。サーバーからは実行しない */
	updateCommand: string | null;
};

/**
 * Homebrew のパッケージ名（formula）。brew が入れた実行ファイルは、実体（シンボリックリンクの先）が
 * 必ず `.../Cellar/<formula>/...` にあるので、そこから取り出す。取り出せなければ Homebrew 管理ではない
 * （Homebrew の python に pip で入れたもの、実体を読めないものなど）。
 * FFprobe は FFmpeg に含まれ、`ffmpeg@7` などの版も実体のパスどおりに案内する
 */
export function homebrewFormula(realPath: string | null): string | null {
	const match = realPath ? /\/Cellar\/([A-Za-z0-9@._+-]+)\//.exec(realPath) : null;
	return match?.[1] ?? null;
}

function defaultRealPath(file: string): string | null {
	try {
		return realpathSync(file);
	} catch {
		return null;
	}
}

/** バージョンを調べる引数。yt-dlp は利用者の設定ファイルとプラグインを読まないようにする（録画と同じ） */
const VERSION_ARGS: Record<DependencyName, string[]> = {
	'yt-dlp': ['--ignore-config', '--no-plugin-dirs', '--version'],
	ffmpeg: ['-hide_banner', '-version'],
	ffprobe: ['-hide_banner', '-version'],
};

const VERSION_TIMEOUT_MS = 5_000;
/** 応答に含めるバージョン行の最大長 */
const MAX_VERSION_LENGTH = 100;

/** 出力の 1 行目からバージョンを取り出す。想定外の形式なら null */
export function parseVersion(name: DependencyName, output: string): string | null {
	const line = output.split(/\r?\n/, 1)[0]?.trim() ?? '';
	if (line === '') return null;
	if (name === 'yt-dlp') {
		return /^[0-9][0-9A-Za-z.+-]*$/.test(line) ? line.slice(0, MAX_VERSION_LENGTH) : null;
	}
	// 例: "ffmpeg version 7.1 Copyright (c) 2000-2024 ..." → "7.1"
	const match = /^ff(?:mpeg|probe) version (\S+)/.exec(line);
	return match?.[1] ? match[1].slice(0, MAX_VERSION_LENGTH) : null;
}

type RunVersion = (file: string, args: string[]) => Promise<string>;

/** 録画処理と同じ環境変数でバージョンを調べる。PATH も設定した実行ファイルのディレクトリと /usr/bin・/bin に絞る */
function createRunVersion(paths: DependencyPaths): RunVersion {
	const env = { ...toolEnv(Object.values(paths)), LC_ALL: 'C' };
	return (file, args) =>
		new Promise((resolve, reject) => {
			execFile(
				file,
				args,
				// 録画処理と同じ許可リストの環境変数だけを渡す（プロキシの認証情報などは引き継がない）。
				// PATH を揃えないと、yt-dlp の zipapp が録画時と別の python3 で動いてしまう
				{ env, timeout: VERSION_TIMEOUT_MS, shell: false },
				(error, stdout) => (error ? reject(error) : resolve(stdout)),
			);
		});
}

/** 依存ツールの情報を調べる。結果は cacheMs の間使い回す（画面を開くたびにプロセスを起動しない） */
export function createDependencyChecker(options: {
	paths: DependencyPaths;
	runVersion?: RunVersion;
	realPath?: (file: string) => string | null;
	cacheMs?: number;
	now?: () => number;
}) {
	const runVersion = options.runVersion ?? createRunVersion(options.paths);
	const realPath = options.realPath ?? defaultRealPath;
	const cacheMs = options.cacheMs ?? 60_000;
	const now = options.now ?? Date.now;
	let cached: { at: number; value: Promise<DependencyInfo[]> } | undefined;
	let inflight = false;

	async function inspect(name: DependencyName): Promise<DependencyInfo> {
		const file = options.paths[name];
		if (!file) {
			return {
				name,
				path: null,
				version: null,
				status: 'not_configured',
				managedBy: null,
				updateCommand: null,
			};
		}
		if (!path.isAbsolute(file)) {
			// 設定の誤り（絶対パスでない）なので、入れた方法は判断しない
			return {
				name,
				path: file,
				version: null,
				status: 'unavailable',
				managedBy: null,
				updateCommand: null,
			};
		}
		const formula = homebrewFormula(realPath(file));
		const management = {
			managedBy: formula ? ('homebrew' as const) : ('other' as const),
			updateCommand: formula ? `brew upgrade ${formula}` : null,
		};
		// バージョンを表示させるだけの短いコマンドで、実行できるかを確かめる
		try {
			const version = parseVersion(name, await runVersion(file, VERSION_ARGS[name]));
			return {
				name,
				path: file,
				version,
				status: version ? 'available' : 'unavailable',
				...management,
			};
		} catch {
			return { name, path: file, version: null, status: 'unavailable', ...management };
		}
	}

	return {
		/**
		 * refresh なら使い回さずに確かめ直す（画面の「再確認」）。
		 * 確認が終わっていない間は、refresh でもその結果を待つ（複数の端末から押しても重ねて起動しない）。
		 * 結果と確かめた時刻は組で返し、別のリクエストの確認と混ざらないようにする
		 */
		async check(refresh = false): Promise<{ at: number; items: DependencyInfo[] }> {
			const expired = !cached || now() - cached.at >= cacheMs;
			if (!cached || ((refresh || expired) && !inflight)) {
				const value = Promise.all(DEPENDENCY_NAMES.map(inspect));
				inflight = true;
				void value.finally(() => {
					inflight = false;
				});
				cached = { at: now(), value };
			}
			const current = cached;
			return { at: current.at, items: await current.value };
		},
	};
}

export type DependencyChecker = ReturnType<typeof createDependencyChecker>;

import { execFile } from 'node:child_process';
import path from 'node:path';
import { inheritedEnv } from '../recording/engine';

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
};

/** バージョンを調べる引数。yt-dlp は利用者の設定ファイルを読まないようにする */
const VERSION_ARGS: Record<DependencyName, string[]> = {
	'yt-dlp': ['--ignore-config', '--version'],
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

const defaultRunVersion: RunVersion = (file, args) =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			// 録画処理と同じ許可リストの環境変数だけを渡す（プロキシの認証情報などは引き継がない）。
			// PATH を揃えないと、yt-dlp の zipapp が録画時と別の python3 で動いてしまう
			{ env: { ...inheritedEnv(), LC_ALL: 'C' }, timeout: VERSION_TIMEOUT_MS, shell: false },
			(error, stdout) => (error ? reject(error) : resolve(stdout)),
		);
	});

/** 依存ツールの情報を調べる。結果は cacheMs の間使い回す（画面を開くたびにプロセスを起動しない） */
export function createDependencyChecker(options: {
	paths: DependencyPaths;
	runVersion?: RunVersion;
	cacheMs?: number;
	now?: () => number;
}) {
	const runVersion = options.runVersion ?? defaultRunVersion;
	const cacheMs = options.cacheMs ?? 60_000;
	const now = options.now ?? Date.now;
	let cached: { at: number; value: Promise<DependencyInfo[]> } | undefined;

	async function inspect(name: DependencyName): Promise<DependencyInfo> {
		const file = options.paths[name];
		if (!file) return { name, path: null, version: null, status: 'not_configured' };
		if (!path.isAbsolute(file)) return { name, path: file, version: null, status: 'unavailable' };
		try {
			const version = parseVersion(name, await runVersion(file, VERSION_ARGS[name]));
			return { name, path: file, version, status: version ? 'available' : 'unavailable' };
		} catch {
			return { name, path: file, version: null, status: 'unavailable' };
		}
	}

	return {
		check(): Promise<DependencyInfo[]> {
			if (!cached || now() - cached.at >= cacheMs) {
				cached = { at: now(), value: Promise.all(DEPENDENCY_NAMES.map(inspect)) };
			}
			return cached.value;
		},
	};
}

export type DependencyChecker = ReturnType<typeof createDependencyChecker>;

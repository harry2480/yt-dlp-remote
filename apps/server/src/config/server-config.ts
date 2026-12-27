import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveStorageRoot } from '../storage/layout';
import { resolveAppPaths } from './paths';

/**
 * サーバーの起動設定（要件定義 §2.2、§19）。
 * 待受アドレスは 127.0.0.1 に固定し、外部公開は Tailscale Serve に限る（§15.1）。
 * 環境変数で変えられるのは、ポート・データの置き場所・依存ツールのパス・公開オリジンと、
 * テスト用の動画メタデータ取得の停止だけ。
 */

/** Web UI から変更できないネットワーク設定。待受アドレスは環境変数でも変えない */
const SERVER_HOST = '127.0.0.1';
const DEFAULT_PORT = 3000;

/** 依存ツールの既定の置き場所（Homebrew の Apple Silicon・Intel の順） */
const EXECUTABLE_DIRECTORIES = ['/opt/homebrew/bin', '/usr/local/bin'];

type ExecutableName = 'yt-dlp' | 'ffmpeg' | 'ffprobe';

const EXECUTABLE_ENV: Record<ExecutableName, string> = {
	'yt-dlp': 'LIVEKEEPER_YTDLP_PATH',
	ffmpeg: 'LIVEKEEPER_FFMPEG_PATH',
	ffprobe: 'LIVEKEEPER_FFPROBE_PATH',
};

type ServerConfig = {
	host: string;
	port: number;
	paths: ReturnType<typeof resolveAppPaths>;
	storageRoot: string;
	/** Web UI のビルド結果。見つからなければ null（API だけを提供する） */
	webRoot: string | null;
	executables: Partial<Record<ExecutableName, string>>;
	/** 公開オリジン（Tailscale Serve の URL）。変更系リクエストの Origin をこれと照合する */
	allowedOrigins: string[];
	/**
	 * 動画のメタデータを oEmbed から取得するか（§12.4、§15.6）。LIVEKEEPER_METADATA_LOOKUP=off で止める（テスト用。
	 * E2E で実 YouTube へ問い合わせないため）。取得先の URL は変えられない
	 */
	metadataLookup: boolean;
};

function resolvePort(value: string | undefined): number {
	if (value === undefined || value === '') return DEFAULT_PORT;
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		throw new Error('LIVEKEEPER_PORT は 1〜65535 の整数で指定してください');
	}
	return port;
}

function resolveExecutable(
	name: ExecutableName,
	env: NodeJS.ProcessEnv,
	exists: (file: string) => boolean,
): string | undefined {
	const configured = env[EXECUTABLE_ENV[name]];
	if (configured) {
		if (!path.isAbsolute(configured)) {
			throw new Error(`${EXECUTABLE_ENV[name]} は絶対パスで指定してください`);
		}
		return path.resolve(configured);
	}
	return EXECUTABLE_DIRECTORIES.map((directory) => path.join(directory, name)).find(exists);
}

function resolveOrigins(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(',')
		.map((origin) => origin.trim())
		.filter((origin) => origin !== '')
		.map((origin) => {
			let url: URL;
			try {
				url = new URL(origin);
			} catch {
				throw new Error('LIVEKEEPER_PUBLIC_ORIGIN の URL が正しくありません');
			}
			if (url.protocol !== 'https:' && url.protocol !== 'http:') {
				throw new Error('LIVEKEEPER_PUBLIC_ORIGIN には http(s) の URL を指定してください');
			}
			return url.origin;
		});
}

function resolveMetadataLookup(value: string | undefined): boolean {
	if (value === undefined || value === '' || value === 'on') return true;
	if (value === 'off') return false;
	throw new Error('LIVEKEEPER_METADATA_LOOKUP は on か off で指定してください');
}

/** 既定の Web UI の置き場所（apps/web/dist） */
const DEFAULT_WEB_ROOT = fileURLToPath(new URL('../../../web/dist', import.meta.url));

export function resolveServerConfig(
	env: NodeJS.ProcessEnv = process.env,
	exists: (file: string) => boolean = existsSync,
): ServerConfig {
	const configuredWebRoot = env.LIVEKEEPER_WEB_DIR;
	if (configuredWebRoot && !path.isAbsolute(configuredWebRoot)) {
		throw new Error('LIVEKEEPER_WEB_DIR は絶対パスで指定してください');
	}
	const webRoot = configuredWebRoot ? path.resolve(configuredWebRoot) : DEFAULT_WEB_ROOT;
	return {
		host: SERVER_HOST,
		port: resolvePort(env.LIVEKEEPER_PORT),
		paths: resolveAppPaths(env),
		storageRoot: resolveStorageRoot(env),
		webRoot: exists(path.join(webRoot, 'index.html')) ? webRoot : null,
		executables: {
			'yt-dlp': resolveExecutable('yt-dlp', env, exists),
			ffmpeg: resolveExecutable('ffmpeg', env, exists),
			ffprobe: resolveExecutable('ffprobe', env, exists),
		},
		allowedOrigins: resolveOrigins(env.LIVEKEEPER_PUBLIC_ORIGIN),
		metadataLookup: resolveMetadataLookup(env.LIVEKEEPER_METADATA_LOOKUP),
	};
}

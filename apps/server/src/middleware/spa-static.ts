import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { API_BASE_PATH } from '@app/shared';
import type { MiddlewareHandler } from 'hono';
import { PathOutsideRootError, resolveWithinRoot } from '../storage/safe-path';

/**
 * Web UI の静的ファイル配信（要件定義 §2.2）。
 * Vite のビルド結果を同一オリジンで配信し、SPA のルーティングのため、
 * 拡張子の無いパスには index.html を返す。API のパスは扱わない。
 */

const CONTENT_TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.webmanifest': 'application/manifest+json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.ico': 'image/x-icon',
	'.webp': 'image/webp',
	'.woff2': 'font/woff2',
	'.txt': 'text/plain; charset=utf-8',
};

/** Vite がファイル名にハッシュを付けるディレクトリ。内容が変われば名前が変わるため長くキャッシュする */
const HASHED_DIRECTORY = 'assets/';

function securityHeaders(): Record<string, string> {
	return {
		'X-Content-Type-Options': 'nosniff',
		'X-Frame-Options': 'DENY',
		'Referrer-Policy': 'no-referrer',
	};
}

function respond(method: string, body: Buffer, headers: Record<string, string>): Response {
	return new Response(method === 'HEAD' ? null : new Uint8Array(body), { status: 200, headers });
}

async function readRegularFile(file: string): Promise<Buffer | null> {
	try {
		const info = await stat(file);
		if (!info.isFile()) return null;
		return await readFile(file);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return null;
		throw error;
	}
}

export function spaStaticMiddleware(options: { root: string }): MiddlewareHandler {
	const root = path.resolve(options.root);
	return async (c, next) => {
		if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
		const requestPath = c.req.path;
		if (requestPath === API_BASE_PATH || requestPath.startsWith(`${API_BASE_PATH}/`)) {
			return next();
		}
		let relative: string;
		try {
			relative = decodeURIComponent(requestPath).replace(/^\/+/, '');
		} catch {
			return next();
		}

		let file: string | null = null;
		if (relative !== '') {
			try {
				file = resolveWithinRoot(root, relative);
			} catch (error) {
				if (error instanceof PathOutsideRootError) return next();
				// 再ビルドの途中などで配信ディレクトリが無い場合は 404 にする
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return next();
				throw error;
			}
		}
		const body = file ? await readRegularFile(file) : null;
		if (body && file) {
			const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
			return respond(c.req.method, body, {
				...securityHeaders(),
				'Content-Type': type,
				'Cache-Control': relative.startsWith(HASHED_DIRECTORY)
					? 'public, max-age=31536000, immutable'
					: 'no-cache',
			});
		}
		// 拡張子のあるパス（存在しないファイル）は 404 にし、画面の HTML を返さない
		if (path.extname(relative) !== '') return next();
		const index = await readRegularFile(path.join(root, 'index.html'));
		if (!index) return next();
		return respond(c.req.method, index, {
			...securityHeaders(),
			'Content-Type': CONTENT_TYPES['.html'] ?? 'text/html',
			'Cache-Control': 'no-cache',
		});
	};
}

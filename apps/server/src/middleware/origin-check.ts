import type { MiddlewareHandler } from 'hono';
import { errorResponse } from '../api/errors';

/**
 * 変更系リクエストの Origin 検証（要件定義 §15.4）。
 * Cookie 認証に対する CSRF を防ぐため、GET / HEAD / OPTIONS 以外は同一オリジンからの要求だけを受け付ける。
 * Origin ヘッダーが無い場合は Sec-Fetch-Site で判定し、どちらも無ければ拒否する。
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function originCheckMiddleware(): MiddlewareHandler {
	return async (c, next) => {
		if (SAFE_METHODS.has(c.req.method)) {
			return next();
		}
		const origin = c.req.header('Origin');
		if (origin !== undefined) {
			if (isSameOrigin(origin, c.req.url, c.req.header('Host'))) {
				return next();
			}
		} else {
			const fetchSite = c.req.header('Sec-Fetch-Site');
			if (fetchSite === 'same-origin' || fetchSite === 'none') {
				return next();
			}
		}
		return errorResponse(
			c,
			403,
			'ORIGIN_NOT_ALLOWED',
			'許可されていない送信元からのリクエストです',
		);
	};
}

/**
 * Origin のホストとポートが、リクエスト先と一致するか。
 * Tailscale Serve は HTTPS を終端して 127.0.0.1 へ転送し、Host ヘッダーは利用者が開いた名前のまま届く。
 * そのためスキームは比較せず、ホスト名とポートで判定する。
 */
function isSameOrigin(origin: string, requestUrl: string, hostHeader: string | undefined): boolean {
	let originUrl: URL;
	try {
		originUrl = new URL(origin);
	} catch {
		return false;
	}
	if (originUrl.protocol !== 'https:' && originUrl.protocol !== 'http:') {
		return false;
	}
	const requestHost = hostHeader ?? new URL(requestUrl).host;
	return originUrl.host.toLowerCase() === requestHost.toLowerCase();
}

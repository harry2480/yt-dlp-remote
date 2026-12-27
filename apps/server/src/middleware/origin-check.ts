import type { MiddlewareHandler } from 'hono';
import { errorResponse } from '../api/errors';
import { type AppLogger, categoryLogger } from '../logging/logger';
import type { RequestIdVariables } from './request-id';

/**
 * 変更系リクエストの Origin 検証（要件定義 §15.4）。
 * Cookie 認証に対する CSRF を防ぐため、GET / HEAD / OPTIONS 以外は同一オリジンからの要求だけを受け付ける。
 * Origin ヘッダーが無い場合は Sec-Fetch-Site で判定し、どちらも無ければ拒否する。
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

type OriginCheckOptions = {
	/**
	 * 公開オリジン（例: https://mac.tailnet.ts.net）。設定した場合は Origin がこれと完全に一致する要求だけを受け付け、
	 * Host ヘッダーを信用しない（DNS リバインディング対策）。未設定ならホスト名とポートで判定する。
	 */
	allowedOrigins?: readonly string[];
};

/**
 * 公開オリジンが未設定なら、起動時に security カテゴリで警告を残す（§15.4）。
 * 未設定だと Origin を Host ヘッダーと比べるため、DNS リバインディングで Mac 上のブラウザを踏み台に
 * POST /auth/login を送られ、ログインの試行制限で締め出されうる
 */
export function warnIfPublicOriginMissing(
	logger: AppLogger,
	allowedOrigins: readonly string[],
): boolean {
	if (allowedOrigins.length > 0) return false;
	categoryLogger(logger, 'security').warn(
		{ errorCode: 'PUBLIC_ORIGIN_NOT_SET' },
		'公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）が設定されていません。Origin を Host ヘッダーと比べるため DNS リバインディングを防げません。Tailscale で公開する場合は https://<Mac の名前>.<tailnet>.ts.net を設定してください',
	);
	return true;
}

export function originCheckMiddleware(
	options: OriginCheckOptions = {},
): MiddlewareHandler<{ Variables: RequestIdVariables }> {
	const allowed = new Set((options.allowedOrigins ?? []).map((origin) => new URL(origin).origin));
	return async (c, next) => {
		if (SAFE_METHODS.has(c.req.method)) {
			return next();
		}
		const origin = c.req.header('Origin');
		if (origin !== undefined) {
			if (
				allowed.size > 0
					? allowed.has(normalizeOrigin(origin) ?? '')
					: isSameOrigin(origin, c.req.url, c.req.header('Host'))
			) {
				return next();
			}
		} else {
			const fetchSite = c.req.header('Sec-Fetch-Site');
			if (fetchSite === 'same-origin' || fetchSite === 'none') {
				return next();
			}
		}
		categoryLogger(c.get('logger'), 'security').warn(
			{ errorCode: 'ORIGIN_NOT_ALLOWED', originHost: origin ? hostOf(origin) : undefined },
			'許可されていない送信元からの変更要求を拒否しました',
		);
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

function normalizeOrigin(origin: string): string | undefined {
	try {
		return new URL(origin).origin;
	} catch {
		return undefined;
	}
}

/** ログには Origin のホスト部分だけを残す */
function hostOf(origin: string): string | undefined {
	try {
		return new URL(origin).host;
	} catch {
		return undefined;
	}
}

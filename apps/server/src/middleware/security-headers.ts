import type { MiddlewareHandler } from 'hono';

/**
 * すべての応答に付けるセキュリティヘッダー（要件定義 §15.4）。
 * CORS のヘッダー（Access-Control-Allow-*）は付けない。別オリジンのページからは API の応答を読めない
 */

/**
 * Web UI の Content-Security-Policy。
 * スクリプト・スタイルは同一オリジンのファイルだけを許し、インラインの実行や eval を許さない。
 * 画像はサムネイル（i.ytimg.com、§15.6 で URL を組み立て直したもの）だけを外部から読む
 */
const WEB_CONTENT_SECURITY_POLICY = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self' https://i.ytimg.com",
	"connect-src 'self'",
	"font-src 'self'",
	"manifest-src 'self'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join('; ');

/** HTML 以外（API の JSON・SSE・静的アセット）には何も読み込ませない */
const RESOURCE_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'";

/**
 * Service Worker（/sw.js）の CSP。Worker にはスクリプトの応答に付いた CSP が適用されるため、
 * 静的アセットのキャッシュとページの取得に要る同一オリジンへの接続だけを許す（§13.1）
 */
const SERVICE_WORKER_PATH = '/sw.js';
const SERVICE_WORKER_CONTENT_SECURITY_POLICY =
	"default-src 'none'; connect-src 'self'; frame-ancestors 'none'";

export function securityHeadersMiddleware(): MiddlewareHandler {
	return async (c, next) => {
		await next();
		const headers = c.res.headers;
		const isHtml = headers.get('Content-Type')?.startsWith('text/html') ?? false;
		const isServiceWorker =
			c.req.path === SERVICE_WORKER_PATH &&
			(headers.get('Content-Type')?.startsWith('text/javascript') ?? false);
		headers.set(
			'Content-Security-Policy',
			isHtml
				? WEB_CONTENT_SECURITY_POLICY
				: isServiceWorker
					? SERVICE_WORKER_CONTENT_SECURITY_POLICY
					: RESOURCE_CONTENT_SECURITY_POLICY,
		);
		headers.set('X-Content-Type-Options', 'nosniff');
		headers.set('X-Frame-Options', 'DENY');
		headers.set('Referrer-Policy', 'no-referrer');
		headers.set('Cross-Origin-Opener-Policy', 'same-origin');
		// 別オリジンのページから <script> や <img> として読み込ませない
		headers.set('Cross-Origin-Resource-Policy', 'same-origin');
	};
}

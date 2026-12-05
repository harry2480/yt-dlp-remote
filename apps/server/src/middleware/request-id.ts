import { randomUUID } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { type AppLogger, categoryLogger } from '../logging/logger';

/**
 * リクエスト ID の付与と API アクセスログ（要件定義 §23.1、§23.2）。
 * 受け取った X-Request-Id は安全な形式の場合だけ引き継ぎ、それ以外は新しく発行する。
 */

export const REQUEST_ID_HEADER = 'X-Request-Id';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

export type RequestIdVariables = {
	requestId: string;
	logger: AppLogger;
};

export function requestIdMiddleware(
	root: AppLogger,
): MiddlewareHandler<{ Variables: RequestIdVariables }> {
	return async (c, next) => {
		const incoming = c.req.header(REQUEST_ID_HEADER);
		const requestId = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
		// ハンドラーのログは既定で app 分類にする。用途に応じて categoryLogger で分類を変える
		const logger = categoryLogger(root, 'app', { requestId });
		c.set('requestId', requestId);
		c.set('logger', logger);

		const startedAt = performance.now();
		try {
			await next();
		} finally {
			// ハンドラーが Response を直接返した場合にも付くよう、処理後に設定する
			try {
				c.res.headers.set(REQUEST_ID_HEADER, requestId);
			} catch {
				// 変更できないヘッダーの Response は対象外
			}
			// クエリ文字列には機密値が入りうるため、パスだけを記録する。
			// durationMs はレスポンスヘッダーを返すまでの時間（SSE などの本文送信時間は含まない）
			categoryLogger(root, 'access', { requestId }).info(
				{
					method: c.req.method,
					path: c.req.path,
					status: c.res.status,
					durationMs: Math.round(performance.now() - startedAt),
				},
				'request completed',
			);
		}
	};
}

import { API_BASE_PATH, type ApiTokenScope } from '@app/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { errorResponse } from '../api/errors';
import { findValidApiToken } from '../auth/api-token';
import { findValidSession, SESSION_COOKIE_NAME } from '../auth/session';
import type { AppDatabase } from '../database/client';
import { categoryLogger } from '../logging/logger';
import type { RequestIdVariables } from './request-id';

/**
 * API の認証と認可（要件定義 §15.2、§15.3）。
 * - Authorization: Bearer があれば API トークンだけで認証する（Cookie は見ない）
 * - それ以外はセッション Cookie で認証する
 * - API トークンで使えるのは、スコープで許した API だけ。ほかは 403
 */

type Route = { method: string; pattern: RegExp; scope: ApiTokenScope };

/** 録画・予約の ID（UUID）。将来 /recordings/export のような API を足しても、自動で許可しない */
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** API トークンで使える API と、必要なスコープ。ここに無い API はセッションでしか使えない */
const TOKEN_ROUTES: readonly Route[] = [
	{ method: 'POST', pattern: /^\/recordings$/, scope: 'recordings:create' },
	{ method: 'GET', pattern: /^\/recordings$/, scope: 'recordings:read' },
	{ method: 'GET', pattern: new RegExp(`^/recordings/${ID}$`), scope: 'recordings:read' },
	{ method: 'POST', pattern: /^\/schedules$/, scope: 'schedules:create' },
	{ method: 'GET', pattern: /^\/schedules$/, scope: 'schedules:read' },
	{ method: 'GET', pattern: new RegExp(`^/schedules/${ID}$`), scope: 'schedules:read' },
];

/** API トークンで呼ぶのに必要なスコープ。API トークンでは使えない API なら null */
export function requiredScope(method: string, path: string): ApiTokenScope | null {
	if (!path.startsWith(`${API_BASE_PATH}/`)) return null;
	// ルーティングと同じく厳密に比べる（末尾のスラッシュなどを正規化しない）
	const relative = path.slice(API_BASE_PATH.length);
	// HEAD は GET と同じ扱いにする
	const normalizedMethod = method === 'HEAD' ? 'GET' : method;
	return (
		TOKEN_ROUTES.find((route) => route.method === normalizedMethod && route.pattern.test(relative))
			?.scope ?? null
	);
}

/** Authorization ヘッダーがあるか（Bearer 以外の形式も含む） */
export function hasAuthorizationHeader(c: Context): boolean {
	return c.req.header('Authorization') !== undefined;
}

function bearerToken(header: string): string | null {
	const match = /^Bearer[ ]+(\S+)\s*$/i.exec(header);
	return match?.[1] ?? null;
}

/** 不正なトークンの警告をログに出す間隔。大量に送られてもログを溢れさせない */
const INVALID_TOKEN_LOG_INTERVAL_MS = 60_000;

export function authenticateMiddleware(
	db: AppDatabase,
	now: () => number = Date.now,
): MiddlewareHandler<{ Variables: RequestIdVariables }> {
	let lastInvalidLogAt = Number.NEGATIVE_INFINITY;
	let suppressedInvalid = 0;
	return async (c, next) => {
		const authorization = c.req.header('Authorization');
		if (authorization !== undefined) {
			const security = categoryLogger(c.get('logger'), 'security');
			const token = bearerToken(authorization);
			const found = token ? findValidApiToken(db, token) : null;
			if (!found) {
				// トークンの値はログに残さない。間隔内の 2 件目以降は数えておき、次の警告にまとめる
				if (now() - lastInvalidLogAt >= INVALID_TOKEN_LOG_INTERVAL_MS) {
					security.warn(
						{ errorCode: 'API_TOKEN_INVALID', suppressedCount: suppressedInvalid },
						'API トークンで認証できませんでした',
					);
					lastInvalidLogAt = now();
					suppressedInvalid = 0;
				} else {
					suppressedInvalid += 1;
				}
				c.header('WWW-Authenticate', 'Bearer');
				return errorResponse(
					c,
					401,
					'UNAUTHENTICATED',
					'API トークンが正しくないか、失効しています',
				);
			}
			const scope = requiredScope(c.req.method, c.req.path);
			if (!scope || !found.scopes.includes(scope)) {
				security.warn(
					{ errorCode: 'API_TOKEN_SCOPE_DENIED', tokenId: found.id, requiredScope: scope },
					'API トークンの権限が足りません',
				);
				return errorResponse(
					c,
					403,
					'INSUFFICIENT_SCOPE',
					scope
						? `この操作には ${scope} の権限が必要です`
						: 'この API は API トークンでは使えません',
					{ requiredScope: scope },
				);
			}
			return next();
		}
		const sessionToken = getCookie(c, SESSION_COOKIE_NAME, 'host');
		if (!sessionToken || !findValidSession(db, sessionToken)) {
			return errorResponse(c, 401, 'UNAUTHENTICATED', 'ログインが必要です');
		}
		return next();
	};
}

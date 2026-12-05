import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { errorResponse } from '../api/errors';
import { findValidSession } from '../auth/session';
import type { AppDatabase } from '../database/client';

/** セッション Cookie の名前。__Host- 接頭辞で Secure・Path=/・Domain なしを強制する */
export const SESSION_COOKIE_NAME = 'ytlr_session';

/** 有効なセッションが無いリクエストを 401 で拒否する（要件定義 §15.2） */
export function requireSessionMiddleware(db: AppDatabase): MiddlewareHandler {
	return async (c, next) => {
		const token = getCookie(c, SESSION_COOKIE_NAME, 'host');
		if (!token || !findValidSession(db, token)) {
			return errorResponse(c, 401, 'UNAUTHENTICATED', 'ログインが必要です');
		}
		return next();
	};
}

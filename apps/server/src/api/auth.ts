import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { getAdminPasswordHash } from '../auth/admin-credential';
import type { LoginRateLimiter } from '../auth/login-rate-limiter';
import { verifyPassword } from '../auth/password';
import { createSession, findValidSession, revokeSession } from '../auth/session';
import type { AppDatabase } from '../database/client';
import { categoryLogger } from '../logging/logger';
import type { RequestIdVariables } from '../middleware/request-id';
import { SESSION_COOKIE_NAME } from '../middleware/require-session';
import { errorResponse } from './errors';

const loginSchema = z.object({ password: z.string().min(1).max(1024) });

type AuthRoutesDeps = {
	db: AppDatabase;
	rateLimiter: LoginRateLimiter;
};

/** 認証 API（§11.2）。APIトークン（/auth/tokens）は Phase 5 で追加する */
export function createAuthRoutes(deps: AuthRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();

	app.post('/login', async (c) => {
		const security = categoryLogger(c.get('logger'), 'security');
		const limit = deps.rateLimiter.check();
		if (!limit.allowed) {
			security.warn({ errorCode: 'LOGIN_RATE_LIMITED' }, 'ログイン試行回数の上限に達しています');
			c.header('Retry-After', String(Math.ceil(limit.retryAfterMs / 1_000)));
			return errorResponse(
				c,
				429,
				'TOO_MANY_LOGIN_ATTEMPTS',
				'しばらく時間をおいてから再度ログインしてください',
			);
		}

		const parsed = loginSchema.safeParse(await c.req.json().catch(() => undefined));
		if (!parsed.success) {
			return errorResponse(c, 400, 'VALIDATION_ERROR', '入力内容が正しくありません');
		}

		const passwordHash = getAdminPasswordHash(deps.db);
		if (!passwordHash) {
			security.warn({ errorCode: 'ADMIN_NOT_CONFIGURED' }, '管理者パスワードが未登録です');
			return errorResponse(
				c,
				503,
				'ADMIN_NOT_CONFIGURED',
				'管理者パスワードが登録されていません。Mac 上でセットアップコマンドを実行してください',
			);
		}

		if (!(await verifyPassword(passwordHash, parsed.data.password))) {
			deps.rateLimiter.recordFailure();
			security.warn({ errorCode: 'LOGIN_FAILED' }, 'ログインに失敗しました');
			return errorResponse(c, 401, 'INVALID_CREDENTIALS', 'パスワードが正しくありません');
		}

		deps.rateLimiter.reset();
		const { token, expiresAt } = createSession(deps.db);
		setCookie(c, SESSION_COOKIE_NAME, token, {
			prefix: 'host',
			httpOnly: true,
			secure: true,
			sameSite: 'Strict',
			path: '/',
			expires: expiresAt,
		});
		security.info('ログインしました');
		return c.json({ authenticated: true, expiresAt: expiresAt.toISOString() });
	});

	app.post('/logout', (c) => {
		const token = getCookie(c, SESSION_COOKIE_NAME, 'host');
		if (token) {
			revokeSession(deps.db, token);
		}
		deleteCookie(c, SESSION_COOKIE_NAME, { prefix: 'host', path: '/', secure: true });
		categoryLogger(c.get('logger'), 'security').info('ログアウトしました');
		return c.body(null, 204);
	});

	app.get('/session', (c) => {
		const token = getCookie(c, SESSION_COOKIE_NAME, 'host');
		const session = token ? findValidSession(deps.db, token) : null;
		if (!session) {
			return errorResponse(c, 401, 'UNAUTHENTICATED', 'ログインが必要です');
		}
		return c.json({ authenticated: true, expiresAt: session.expiresAt.toISOString() });
	});

	return app;
}

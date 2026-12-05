import {
	type ApiTokenListResponse,
	createApiTokenRequestSchema,
	loginRequestSchema,
	type SessionResponse,
} from '@app/shared';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { getAdminPasswordHash } from '../auth/admin-credential';
import { createApiToken, listApiTokens, revokeApiToken } from '../auth/api-token';
import type { LoginRateLimiter } from '../auth/login-rate-limiter';
import { verifyPassword } from '../auth/password';
import {
	createSession,
	findValidSession,
	revokeSession,
	SESSION_COOKIE_NAME,
} from '../auth/session';
import type { AppDatabase } from '../database/client';
import { categoryLogger } from '../logging/logger';
import type { RequestIdVariables } from '../middleware/request-id';
import { errorResponse } from './errors';

type AuthRoutesDeps = {
	db: AppDatabase;
	rateLimiter: LoginRateLimiter;
};

/**
 * 認証 API（§11.2）。
 * API トークンの管理（/auth/tokens）はセッションでだけ使える（API トークンでトークンを増やせない）
 */
export function createAuthRoutes(deps: AuthRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();

	app.post('/login', async (c) => {
		const security = categoryLogger(c.get('logger'), 'security');
		const parsed = loginRequestSchema.safeParse(await c.req.json().catch(() => undefined));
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

		// 照合の前に試行の枠を確保する（照合中の並列要求で制限を回避させない）
		const attempt = deps.rateLimiter.begin();
		if (!attempt.allowed) {
			security.warn({ errorCode: 'LOGIN_RATE_LIMITED' }, 'ログイン試行回数の上限に達しています');
			c.header('Retry-After', String(Math.ceil(attempt.retryAfterMs / 1_000)));
			return errorResponse(
				c,
				429,
				'TOO_MANY_LOGIN_ATTEMPTS',
				'しばらく時間をおいてから再度ログインしてください',
			);
		}
		let result: Awaited<ReturnType<typeof verifyPassword>> = 'error';
		try {
			result = await verifyPassword(passwordHash, parsed.data.password);
		} finally {
			attempt.finish(result === 'match' ? 'success' : result === 'mismatch' ? 'failure' : 'error');
		}
		if (result === 'error') {
			security.error(
				{ errorCode: 'ADMIN_HASH_INVALID' },
				'保存されている管理者パスワードのハッシュを照合できません',
			);
			return errorResponse(
				c,
				503,
				'ADMIN_NOT_CONFIGURED',
				'管理者パスワードを照合できません。Mac 上でセットアップコマンドを実行し直してください',
			);
		}
		if (result === 'mismatch') {
			security.warn({ errorCode: 'LOGIN_FAILED' }, 'ログインに失敗しました');
			return errorResponse(c, 401, 'INVALID_CREDENTIALS', 'パスワードが正しくありません');
		}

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
		return c.json<SessionResponse>({ authenticated: true, expiresAt: expiresAt.toISOString() });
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
		return c.json<SessionResponse>({
			authenticated: true,
			expiresAt: session.expiresAt.toISOString(),
		});
	});

	app.get('/tokens', (c) => c.json<ApiTokenListResponse>({ items: listApiTokens(deps.db) }));

	app.post('/tokens', async (c) => {
		const parsed = createApiTokenRequestSchema.safeParse(await c.req.json().catch(() => undefined));
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}
		const created = createApiToken(deps.db, parsed.data);
		// 平文のトークンはログに残さない
		categoryLogger(c.get('logger'), 'security').info(
			{ tokenId: created.id, scopes: created.scopes },
			'API トークンを発行しました',
		);
		// 平文は発行時のこの応答でだけ返す。キャッシュさせない
		c.header('Cache-Control', 'no-store');
		return c.json(created, 201);
	});

	app.delete('/tokens/:id', (c) => {
		const revoked = revokeApiToken(deps.db, c.req.param('id'));
		if (!revoked) {
			return errorResponse(c, 404, 'API_TOKEN_NOT_FOUND', 'API トークンが見つかりません');
		}
		categoryLogger(c.get('logger'), 'security').info(
			{ tokenId: revoked.id },
			'API トークンを失効させました',
		);
		return c.json(revoked);
	});

	return app;
}

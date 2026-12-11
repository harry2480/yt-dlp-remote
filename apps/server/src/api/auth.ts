import {
	type ApiTokenListResponse,
	changePasswordRequestSchema,
	createApiTokenRequestSchema,
	type IssueRecoveryCodeResponse,
	issueRecoveryCodeRequestSchema,
	loginRequestSchema,
	type RecoveryCodeStatusResponse,
	resetPasswordRequestSchema,
	type SessionResponse,
} from '@app/shared';
import { type Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
	changeAdminPassword,
	getAdminPasswordHash,
	resetAdminPasswordWithRecoveryCode,
} from '../auth/admin-credential';
import { createApiToken, listApiTokens, revokeApiToken } from '../auth/api-token';
import type { LoginRateLimiter } from '../auth/login-rate-limiter';
import {
	checkPasswordPolicy,
	PASSWORD_MAX_LENGTH,
	PASSWORD_MIN_LENGTH,
	verifyPassword,
} from '../auth/password';
import {
	getRecoveryCodeIssuedAt,
	issueRecoveryCode,
	matchesRecoveryCode,
} from '../auth/recovery-code';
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

	/** ログイン中のセッション。無ければ null（API トークンはスコープの表に無いため、ここへ来る前に 403 になる） */
	function currentSession(c: Context) {
		const token = getCookie(c, SESSION_COOKIE_NAME, 'host');
		return token ? findValidSession(deps.db, token) : null;
	}

	/**
	 * 現在のパスワードを照合する。一致すれば null、そうでなければ返す応答。
	 * ログインと同じ試行回数制限で数える（セッションを奪われても総当たりさせない）
	 */
	async function verifyCurrentPassword(c: Context, password: string): Promise<Response | null> {
		const security = categoryLogger(c.get('logger'), 'security');
		const passwordHash = getAdminPasswordHash(deps.db);
		if (!passwordHash) {
			return errorResponse(
				c,
				503,
				'ADMIN_NOT_CONFIGURED',
				'管理者パスワードが登録されていません。Mac 上でセットアップコマンドを実行してください',
			);
		}
		const attempt = deps.rateLimiter.begin();
		if (!attempt.allowed) return rateLimited(c, attempt.retryAfterMs);
		let result: Awaited<ReturnType<typeof verifyPassword>> = 'error';
		try {
			result = await verifyPassword(passwordHash, password);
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
			security.warn(
				{ errorCode: 'CURRENT_PASSWORD_MISMATCH' },
				'現在のパスワードの照合に失敗しました',
			);
			// 401 にすると画面がログアウト扱いにするため、400 で返す
			return errorResponse(
				c,
				400,
				'INVALID_CURRENT_PASSWORD',
				'現在のパスワードが正しくありません',
			);
		}
		return null;
	}

	function rateLimited(c: Context, retryAfterMs: number) {
		categoryLogger(c.get('logger'), 'security').warn(
			{ errorCode: 'LOGIN_RATE_LIMITED' },
			'パスワードの照合回数の上限に達しています',
		);
		c.header('Retry-After', String(Math.ceil(retryAfterMs / 1_000)));
		return errorResponse(
			c,
			429,
			'TOO_MANY_LOGIN_ATTEMPTS',
			'しばらく時間をおいてから再度お試しください',
		);
	}

	function passwordPolicyError(c: Context) {
		return errorResponse(
			c,
			400,
			'PASSWORD_POLICY',
			`新しいパスワードは ${PASSWORD_MIN_LENGTH}〜${PASSWORD_MAX_LENGTH} 文字にしてください`,
		);
	}

	// パスワードの変更（§15.2）。セッションでだけ使える
	app.post('/password', async (c) => {
		const session = currentSession(c);
		if (!session) return errorResponse(c, 401, 'UNAUTHENTICATED', 'ログインが必要です');
		const parsed = changePasswordRequestSchema.safeParse(await c.req.json().catch(() => undefined));
		if (!parsed.success) {
			return errorResponse(c, 400, 'VALIDATION_ERROR', '入力内容が正しくありません');
		}
		const rejected = await verifyCurrentPassword(c, parsed.data.currentPassword);
		if (rejected) return rejected;

		const changed = await changeAdminPassword(deps.db, parsed.data.newPassword, session.id);
		if (!changed.ok) return passwordPolicyError(c);
		categoryLogger(c.get('logger'), 'security').info(
			'パスワードを変更しました。ほかの端末のセッションを失効させました',
		);
		return c.body(null, 204);
	});

	// 復旧コード（§15.2）。発行状況の確認と発行はセッションでだけ使える
	app.get('/recovery-code', (c) => {
		if (!currentSession(c)) return errorResponse(c, 401, 'UNAUTHENTICATED', 'ログインが必要です');
		return c.json<RecoveryCodeStatusResponse>({
			issuedAt: getRecoveryCodeIssuedAt(deps.db)?.toISOString() ?? null,
		});
	});

	app.post('/recovery-code', async (c) => {
		if (!currentSession(c)) return errorResponse(c, 401, 'UNAUTHENTICATED', 'ログインが必要です');
		const parsed = issueRecoveryCodeRequestSchema.safeParse(
			await c.req.json().catch(() => undefined),
		);
		if (!parsed.success) {
			return errorResponse(c, 400, 'VALIDATION_ERROR', '入力内容が正しくありません');
		}
		// セッションを奪われても復旧コードを作らせないよう、現在のパスワードを求める
		const rejected = await verifyCurrentPassword(c, parsed.data.currentPassword);
		if (rejected) return rejected;
		const { code, issuedAt } = issueRecoveryCode(deps.db);
		// 平文の復旧コードはログに残さない
		categoryLogger(c.get('logger'), 'security').info('復旧コードを発行しました');
		c.header('Cache-Control', 'no-store');
		return c.json<IssueRecoveryCodeResponse>({ code, issuedAt: issuedAt.toISOString() }, 201);
	});

	// 復旧コードでのパスワードの再設定（§15.2）。ログインせずに使う
	app.post('/reset-password', async (c) => {
		const security = categoryLogger(c.get('logger'), 'security');
		const parsed = resetPasswordRequestSchema.safeParse(await c.req.json().catch(() => undefined));
		if (!parsed.success) {
			return errorResponse(c, 400, 'VALIDATION_ERROR', '入力内容が正しくありません');
		}
		// 照合の前に試行の枠を確保する（並列に送って制限を回避させない）
		const attempt = deps.rateLimiter.begin();
		if (!attempt.allowed) return rateLimited(c, attempt.retryAfterMs);
		let matched: boolean;
		try {
			matched = matchesRecoveryCode(deps.db, parsed.data.recoveryCode);
		} catch (error) {
			attempt.finish('error');
			throw error;
		}
		if (!matched) {
			attempt.finish('failure');
			security.warn({ errorCode: 'RECOVERY_CODE_INVALID' }, '復旧コードで再設定できませんでした');
			return errorResponse(c, 400, 'INVALID_RECOVERY_CODE', '復旧コードが正しくありません');
		}
		// 新しいパスワードが条件を満たさないときは、コードを消費せず、失敗にも数えない
		if (checkPasswordPolicy(parsed.data.newPassword)) {
			attempt.finish('error');
			return passwordPolicyError(c);
		}
		attempt.finish('success');
		const reset = await resetAdminPasswordWithRecoveryCode(deps.db, parsed.data.newPassword);
		if (!reset.ok) return passwordPolicyError(c);
		security.info('復旧コードでパスワードを再設定しました。すべてのセッションを失効させました');
		return c.body(null, 204);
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

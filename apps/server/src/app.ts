import { API_BASE_PATH } from '@app/shared';
import { Hono } from 'hono';
import { createAuthRoutes } from './api/auth';
import { createRecordingRoutes } from './api/recordings';
import { createLoginRateLimiter, type LoginRateLimiter } from './auth/login-rate-limiter';
import type { AppDatabase } from './database/client';
import type { AppLogger } from './logging/logger';
import { errorHandler } from './middleware/error-handler';
import { originCheckMiddleware } from './middleware/origin-check';
import { type RequestIdVariables, requestIdMiddleware } from './middleware/request-id';
import { requireSessionMiddleware } from './middleware/require-session';

type AppDeps = {
	db: AppDatabase;
	logger: AppLogger;
	onRecordingQueued?: () => void;
	loginRateLimiter?: LoginRateLimiter;
};

/** HTTP アプリケーションを組み立てる。サーバーの起動とは分けてテストできるようにする */
export function createApp(deps: AppDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();
	app.use(requestIdMiddleware(deps.logger));
	app.onError(errorHandler);
	app.use(`${API_BASE_PATH}/*`, originCheckMiddleware());
	app.route(
		`${API_BASE_PATH}/auth`,
		createAuthRoutes({
			db: deps.db,
			rateLimiter: deps.loginRateLimiter ?? createLoginRateLimiter(),
		}),
	);
	// 認証 API 以外はセッションが必要
	app.use(`${API_BASE_PATH}/recordings/*`, requireSessionMiddleware(deps.db));
	app.use(`${API_BASE_PATH}/recordings`, requireSessionMiddleware(deps.db));
	app.route(
		`${API_BASE_PATH}/recordings`,
		createRecordingRoutes({ db: deps.db, onRecordingQueued: deps.onRecordingQueued }),
	);
	return app;
}

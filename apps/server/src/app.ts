import { API_BASE_PATH } from '@app/shared';
import { Hono } from 'hono';
import { createRecordingRoutes } from './api/recordings';
import type { AppDatabase } from './database/client';
import type { AppLogger } from './logging/logger';
import { errorHandler } from './middleware/error-handler';
import { type RequestIdVariables, requestIdMiddleware } from './middleware/request-id';

type AppDeps = {
	db: AppDatabase;
	logger: AppLogger;
	onRecordingQueued?: () => void;
};

/** HTTP アプリケーションを組み立てる。サーバーの起動とは分けてテストできるようにする */
export function createApp(deps: AppDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();
	app.use(requestIdMiddleware(deps.logger));
	app.onError(errorHandler);
	app.route(
		`${API_BASE_PATH}/recordings`,
		createRecordingRoutes({ db: deps.db, onRecordingQueued: deps.onRecordingQueued }),
	);
	return app;
}

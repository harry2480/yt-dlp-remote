import { API_BASE_PATH, type PowerStatusResponse } from '@app/shared';
import { Hono } from 'hono';
import { createAuthRoutes } from './api/auth';
import { createChannelRoutes } from './api/channels';
import { createEventRoutes } from './api/events';
import { createMetadataRoutes } from './api/metadata';
import { createRecordingRoutes } from './api/recordings';
import { createScheduleRoutes } from './api/schedules';
import { createSettingsRoutes } from './api/settings';
import { createHealthRoutes, createSystemRoutes } from './api/system';
import { createLoginRateLimiter, type LoginRateLimiter } from './auth/login-rate-limiter';
import type { AppDatabase } from './database/client';
import { createEventBus, type EventBus } from './events/event-bus';
import type { AppLogger } from './logging/logger';
import { authenticateMiddleware, hasAuthorizationHeader } from './middleware/authenticate';
import { errorHandler } from './middleware/error-handler';
import { originCheckMiddleware } from './middleware/origin-check';
import { type RequestIdVariables, requestIdMiddleware } from './middleware/request-id';
import { securityHeadersMiddleware } from './middleware/security-headers';
import { spaStaticMiddleware } from './middleware/spa-static';
import type { ReadOnlySettings } from './services/settings-service';
import type { StorageMonitor } from './storage/storage-monitor';
import type { DependencyChecker } from './system/dependencies';
import type { TailscaleChecker } from './system/tailscale';
import type { MetadataResolver } from './system/youtube-metadata';

type AppDeps = {
	db: AppDatabase;
	logger: AppLogger;
	onRecordingQueued?: () => void;
	onRecordingStopRequested?: (id: string) => void;
	loginRateLimiter?: LoginRateLimiter;
	/** 公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）。変更系リクエストの Origin を完全一致で検証する */
	allowedOrigins?: readonly string[];
	/** SSE で配信するイベントの経路。録画ワーカーと共有する（§14） */
	eventBus?: EventBus;
	/** SSE のハートビートの間隔（sse_heartbeat_interval、既定 15 秒） */
	sseHeartbeatIntervalMs?: number;
	/** 保存先の空き容量の監視。録画の受付前に確かめる（§8.5） */
	storage?: Pick<StorageMonitor, 'current'>;
	/** 録画データの保存先ルート。録画ファイルの削除はこの配下に限る（§15.7） */
	storageRoot?: string;
	/** 依存ツール（yt-dlp・FFmpeg・FFprobe）の情報 */
	dependencies?: DependencyChecker;
	/** Tailscale の状態（ログイン後の /system だけに出す） */
	tailscale?: TailscaleChecker;
	/** 電源とスリープ防止の状態（GET /system、§16.3） */
	powerStatus?: () => PowerStatusResponse;
	/** 変更できない設定（server_host・server_port）の実際の値 */
	readOnlySettings?: Partial<ReadOnlySettings>;
	/** アプリのバージョンとプロセスの起動時刻（GET /system） */
	appVersion?: string;
	startedAt?: Date;
	/** Web UI のビルド結果（apps/web/dist）。省略すると静的ファイルを配信しない */
	webRoot?: string;
	/** YouTube のメタデータの取得。無ければメタデータを返さない（URL の検証だけをする） */
	metadata?: MetadataResolver;
};

/** セッションなしで使える API（§15.2）。これ以外の API はすべてセッションが必要 */
const PUBLIC_API_PATHS = new Set([
	`${API_BASE_PATH}/auth/login`,
	`${API_BASE_PATH}/auth/logout`,
	`${API_BASE_PATH}/auth/session`,
	// パスワードを忘れたときの復旧コードでの再設定。ログインできないときに使う
	`${API_BASE_PATH}/auth/reset-password`,
	// 監視・起動確認のため。応答は稼働状態だけ
	`${API_BASE_PATH}/health`,
]);

/** HTTP アプリケーションを組み立てる。サーバーの起動とは分けてテストできるようにする */
export function createApp(deps: AppDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();
	const eventBus =
		deps.eventBus ??
		createEventBus({
			onListenerError: (error) =>
				deps.logger.warn(
					{ err: error, errorCode: 'EVENT_LISTENER_FAILED' },
					'イベントの配信に失敗しました',
				),
		});
	const publish = eventBus.publish;
	const { storage } = deps;
	// エラー応答・404 を含むすべての応答に付ける
	app.use(securityHeadersMiddleware());
	app.use(requestIdMiddleware(deps.logger));
	app.onError(errorHandler);
	// API の応答（認証・トークン一覧・設定・システム情報・エラーを含む）を既定でキャッシュさせない（§15.4）。
	// 個別に Cache-Control を付けた応答（録画ファイルの配信、SSE）はその値を使う
	app.use(`${API_BASE_PATH}/*`, async (c, next) => {
		await next();
		if (!c.res.headers.has('Cache-Control')) c.res.headers.set('Cache-Control', 'no-store');
	});
	const originCheck = originCheckMiddleware({ allowedOrigins: deps.allowedOrigins });
	// API トークン（Authorization ヘッダー）で呼ぶ要求は Origin 検証の対象外にする（§15.3）。
	// ブラウザは別オリジンから Authorization ヘッダーを付けて送れない（CORS を許可していない）ため CSRF にならず、
	// 認証でも Cookie を見ない。セッションなしで使える API は従来どおり Origin を検証する
	app.use(`${API_BASE_PATH}/*`, (c, next) =>
		hasAuthorizationHeader(c) && !PUBLIC_API_PATHS.has(c.req.path) ? next() : originCheck(c, next),
	);
	// 新しい API を足したときに認証を付け忘れないよう、既定で認証を求める。
	// API トークンで使える API はスコープの表（middleware/authenticate.ts）に載せたものだけ
	const authenticate = authenticateMiddleware(deps.db);
	app.use(`${API_BASE_PATH}/*`, (c, next) =>
		PUBLIC_API_PATHS.has(c.req.path) ? next() : authenticate(c, next),
	);
	app.route(
		`${API_BASE_PATH}/auth`,
		createAuthRoutes({
			db: deps.db,
			rateLimiter: deps.loginRateLimiter ?? createLoginRateLimiter(),
		}),
	);
	app.route(
		`${API_BASE_PATH}/recordings`,
		createRecordingRoutes({
			db: deps.db,
			onRecordingQueued: deps.onRecordingQueued,
			onRecordingStopRequested: deps.onRecordingStopRequested,
			publish,
			checkStorage: storage ? () => storage.current() : undefined,
			storageRoot: deps.storageRoot,
		}),
	);
	app.route(`${API_BASE_PATH}/schedules`, createScheduleRoutes({ db: deps.db, publish }));
	app.route(`${API_BASE_PATH}/channels`, createChannelRoutes({ db: deps.db }));
	app.route(`${API_BASE_PATH}/health`, createHealthRoutes({ db: deps.db }));
	app.route(
		`${API_BASE_PATH}/system`,
		createSystemRoutes({
			db: deps.db,
			appVersion: deps.appVersion,
			startedAt: deps.startedAt,
			storageRoot: deps.storageRoot,
			checkStorage: storage ? () => storage.current() : undefined,
			dependencies: deps.dependencies,
			powerStatus: deps.powerStatus,
			tailscale: deps.tailscale,
			publicOriginConfigured: (deps.allowedOrigins?.length ?? 0) > 0,
		}),
	);
	app.route(
		`${API_BASE_PATH}/settings`,
		createSettingsRoutes({ db: deps.db, readOnly: deps.readOnlySettings }),
	);
	app.route(`${API_BASE_PATH}/metadata`, createMetadataRoutes({ resolver: deps.metadata }));
	app.route(
		`${API_BASE_PATH}/events`,
		createEventRoutes({
			db: deps.db,
			bus: eventBus,
			heartbeatIntervalMs: deps.sseHeartbeatIntervalMs,
		}),
	);
	// API に一致しなかった GET を、Web UI の静的ファイルと SPA のルーティングで扱う（§2.2）
	if (deps.webRoot) app.use('*', spaStaticMiddleware({ root: deps.webRoot }));
	return app;
}

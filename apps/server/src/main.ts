import { statfsSync } from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { API_BASE_PATH } from '@app/shared';
import { createAdaptorServer } from '@hono/node-server';
import { createApp } from './app';
import { resolveAppPaths } from './config/paths';
import { resolveServerConfig } from './config/server-config';
import { createBackupScheduler, runMigrationsWithBackup } from './database/backup';
import { openPrivateDatabase } from './database/private-files';
import { createEventBus } from './events/event-bus';
import { storageWarningEvent } from './events/storage-events';
import { createLogDestination, resolveLogDirectories } from './logging/log-files';
import { type AppLogger, categoryLogger, createLogger } from './logging/logger';
import { maskString, maskValue } from './logging/mask';
import { warnIfPublicOriginMissing } from './middleware/origin-check';
import { createYtDlpChannelChecker } from './monitoring/channel-checker';
import { createChannelMonitor } from './monitoring/channel-monitor';
import { createDiscordClient } from './notifications/discord-client';
import { createNotifier } from './notifications/notifier';
import { createKeychainWebhookReader } from './notifications/webhook-secret';
import { createSpawnRecordingEngine, isFfprobeOutsideFfmpegDirectory } from './recording/engine';
import { createMediaPostProcessor, type MediaPostProcessor } from './recording/media-post-process';
import { createScheduler } from './scheduler/scheduler';
import { createAutoDeleteScheduler } from './services/auto-delete-service';
import { readSettings } from './services/settings-service';
import { ensureStorageLayout } from './storage/layout';
import { createStorageMonitor } from './storage/storage-monitor';
import { createDependencyChecker } from './system/dependencies';
import { checkRestartGuard, RESTART_GUARD_LIMITS, recordCleanExit } from './system/restart-guard';
import { exitIfRoot } from './system/root-guard';
import { acquireServerLock } from './system/server-lock';
import { sleepActivity } from './system/sleep-activity';
import { createSleepPreventer } from './system/sleep-prevention';
import { createTailscaleChecker, startupGuidance } from './system/tailscale';
import { createMetadataResolver } from './system/youtube-metadata';
import { createRecordingWorker, type RecordingWorker } from './workers/recording-worker';

/**
 * サーバーの起動（要件定義 §2.2、§17）。
 * DB・録画ワーカー・スケジューラー・チャンネル監視・容量監視・HTTP サーバーを組み立て、SIGTERM / SIGINT で順に止める。
 * 設定（§19）は起動時に DB から読む。画面で変えた設定は再起動後に反映される。
 */

/** 録画エンジンに渡す、見つからなかった yt-dlp の代わりの値（起動に失敗して録画が failed になる） */
const MISSING_YTDLP = '/nonexistent/yt-dlp';

const APP_VERSION = '0.1.0';

export function describeServer(): { apiBasePath: string } {
	return { apiBasePath: API_BASE_PATH };
}

export async function startServer(env: NodeJS.ProcessEnv = process.env) {
	const config = resolveServerConfig(env);
	// ログはファイルに書き、日付・サイズで分割して古いものを消す（§23.3）。端末から起動したときは画面にも出す
	const logFiles = createLogDestination({
		directories: resolveLogDirectories(env),
		// 保存期間は設定を読んでから決める（それまでは片付けない）
		retentionDays: null,
		echo: process.stdout.isTTY ? process.stdout : undefined,
	});
	const logger = createLogger({ destination: logFiles });
	const appLogger = categoryLogger(logger, 'app');

	// DB を開く前に印を残し、復元コマンドが動いているサーバーの DB を差し替えないようにする
	const releaseLock = await acquireServerLock(config.paths.runtimeDirectory);
	// データのルートと database/ を 0700、DB と -wal・-shm を 0600 にする（既存のものも絞る）
	const database = openPrivateDatabase(config.paths);
	const preMigration = await runMigrationsWithBackup(database, config.paths.backupsDirectory);
	if (preMigration) {
		appLogger.info(
			{ backup: preMigration.name },
			'マイグレーションの前にデータベースをバックアップしました',
		);
	}
	const { db } = database;
	ensureStorageLayout(config.storageRoot);

	const readOnlySettings = { server_host: config.host, server_port: config.port };
	const settings = readSettings({
		db,
		readOnly: readOnlySettings,
		onInvalid: (key) =>
			appLogger.warn(
				{ key, errorCode: 'INVALID_SETTING' },
				'保存された設定値が正しくないため既定値を使います',
			),
	});

	const backups = createBackupScheduler({
		source: database.sqlite,
		directory: config.paths.backupsDirectory,
		intervalHours: settings.db_backup_interval,
		retentionDays: settings.db_backup_retention,
		logger: appLogger,
	});

	logFiles.setRetentionDays(settings.log_retention);

	// Discord 通知（§18）。設定で無効なら送らない。録画処理とは別のタイマーで動く
	const notifier = createNotifier({
		db: database.db,
		logger: appLogger,
		client: createDiscordClient(),
		readWebhookUrl: createKeychainWebhookReader(),
	});

	const eventBus = createEventBus({
		onListenerError: (error) =>
			appLogger.warn(
				{ err: error, errorCode: 'EVENT_LISTENER_FAILED' },
				'イベントの配信に失敗しました',
			),
	});

	let worker: RecordingWorker | undefined;
	const storage = createStorageMonitor({
		root: config.storageRoot,
		minimumFreeBytes: settings.minimum_free_disk,
		intervalMs: settings.storage_check_interval * 1_000,
		activeRecordingIds: () => worker?.activeRecordingIds() ?? [],
		onChange: (status) => {
			if (!status.ok) eventBus.publish(storageWarningEvent(status));
		},
		onError: (error) =>
			categoryLogger(logger, 'recording').error(
				{ err: error, errorCode: 'STORAGE_CHECK_FAILED' },
				'保存先の空き容量を確かめられませんでした',
			),
	});

	const ytDlp = config.executables['yt-dlp'];
	if (!ytDlp) {
		appLogger.error(
			{ errorCode: 'YTDLP_NOT_FOUND' },
			'yt-dlp が見つかりません。LIVEKEEPER_YTDLP_PATH で絶対パスを指定してください',
		);
	}
	if (isFfprobeOutsideFfmpegDirectory(config.executables)) {
		appLogger.warn(
			{ errorCode: 'FFPROBE_DIRECTORY_MISMATCH' },
			'FFprobe が FFmpeg と別のディレクトリにあります。yt-dlp は FFmpeg と同じディレクトリの FFprobe を使うため、LIVEKEEPER_FFPROBE_PATH の FFprobe と食い違います。FFmpeg と FFprobe は同じディレクトリに置いてください',
		);
	}
	const missedGraceMs = settings.missed_schedule_grace * 1_000;
	// 画面のプレビューと録画開始時のタイトル取得で、取得結果のキャッシュを共有する（§15.6、§20.2）。
	// LIVEKEEPER_METADATA_LOOKUP=off（テスト用）なら取得せず、どちらも「取得できなかった」として扱う
	const metadata = config.metadataLookup ? createMetadataResolver() : undefined;
	// チャンネル監視と、録画の異常終了時に配信が終わったかの確認（§7.5）で、同じ yt-dlp の問い合わせを使う
	const liveChecker = createYtDlpChannelChecker({ executablePath: ytDlp ?? MISSING_YTDLP });
	worker = createRecordingWorker({
		db,
		engine: createSpawnRecordingEngine({
			executablePath: ytDlp ?? MISSING_YTDLP,
			// yt-dlp が結合に使う FFmpeg を、サーバーが直接起動する FFmpeg と揃える（§15.5）
			ffmpegPath: config.executables.ffmpeg,
			ffprobePath: config.executables.ffprobe,
		}),
		logger,
		storageRoot: config.storageRoot,
		pollIntervalMs: settings.scheduler_interval * 1_000,
		maxConcurrent: settings.max_concurrent_recordings,
		maxConcurrentWaiting: settings.max_concurrent_waiting_jobs,
		maxLiveWaitMs: settings.max_live_wait * 1_000,
		missedGraceMs,
		maxRecordingDurationMs: settings.max_recording_duration * 1_000,
		retryPolicy: {
			maxAttempts: settings.retry_max_attempts,
			initialDelayMs: settings.retry_initial_delay * 1_000,
			maxDelayMs: settings.retry_max_delay * 1_000,
		},
		gracefulStopTimeoutMs: settings.graceful_stop_timeout * 1_000,
		storage,
		publish: eventBus.publish,
		progressIntervalMs: settings.progress_update_interval * 1_000,
		postProcessor: createPostProcessor(config.executables, appLogger),
		metadata,
		streamEndChecker: liveChecker,
	});
	const recordingWorker = worker;
	let workerStarted = false;
	// 録画ファイルの自動削除（§8.5）。設定が無効なら何もしない。設定は実行のたびに読む
	const autoDelete = createAutoDeleteScheduler({
		db,
		storageRoot: config.storageRoot,
		logger: categoryLogger(logger, 'recording'),
		activeRecordingIds: () => recordingWorker.activeRecordingIds(),
		publish: eventBus.publish,
	});
	const scheduler = createScheduler({
		db,
		logger,
		intervalMs: settings.scheduler_interval * 1_000,
		missedGraceMs,
		onDispatched: () => recordingWorker.tick(),
		publish: eventBus.publish,
	});
	// チャンネル監視（FR-014）。yt-dlp が見つからなければ確認は起動に失敗し、チャンネルのエラーとして記録される
	const channelMonitor = createChannelMonitor({
		db,
		logger,
		checker: liveChecker,
		baseIntervalMs: settings.channel_check_interval * 1_000,
		liveFromStart: settings.default_live_from_start,
		onRecordingCreated: () => recordingWorker.tick(),
		publish: eventBus.publish,
	});

	const sleepPreventer = createSleepPreventer({
		policy: {
			mode: settings.prevent_sleep_on_ac,
			preventOnBattery: settings.prevent_sleep_on_battery,
		},
		activity: () => sleepActivity(db),
		logger: categoryLogger(logger, 'app'),
		// 画面にシステム情報（スリープ防止の状態）を取り直させる
		onChange: () =>
			eventBus.publish({ type: 'system.status', data: { serverTime: new Date().toISOString() } }),
	});
	// 録画・予約の状態が変わったら、定期確認を待たずに確かめ直す
	eventBus.subscribe((event) => {
		const relevant =
			(event.type.startsWith('recording.') && event.type !== 'recording.progress') ||
			event.type.startsWith('schedule.');
		if (relevant) void sleepPreventer.update();
	});

	const tailscale = createTailscaleChecker({ port: config.port });
	const app = createApp({
		db,
		logger,
		// 起動時の復旧が始まる前に録画を起動しない（受け付けたジョブは復旧後の tick で拾う）
		onRecordingQueued: () => {
			if (workerStarted) recordingWorker.tick();
		},
		onRecordingStopRequested: (id) => void recordingWorker.requestStop(id),
		allowedOrigins: config.allowedOrigins,
		eventBus,
		sseHeartbeatIntervalMs: settings.sse_heartbeat_interval * 1_000,
		storage,
		storageRoot: config.storageRoot,
		dependencies: createDependencyChecker({ paths: config.executables }),
		powerStatus: () => sleepPreventer.status(),
		tailscale,
		readOnlySettings,
		appVersion: APP_VERSION,
		startedAt: new Date(),
		webRoot: config.webRoot ?? undefined,
		metadata,
	});
	if (!config.webRoot) {
		appLogger.warn('Web UI のビルド結果が見つからないため、API だけを提供します（pnpm build）');
	}
	// 公開オリジンの設定漏れを、起動ログ（security）と GET /system に出す
	warnIfPublicOriginMissing(logger, config.allowedOrigins);

	// ポートを確保できてから録画ワーカーを動かす。二重起動した側が、動いている側の録画を
	// 「前回の残り」と見なして止めないようにする
	const server = createAdaptorServer({ fetch: app.fetch }) as Server;
	try {
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(config.port, config.host, () => {
				server.off('error', reject);
				resolve();
			});
		});
	} catch (error) {
		database.close();
		releaseLock();
		logFiles.close();
		throw error;
	}
	server.on('error', (error) =>
		appLogger.error(
			{ err: error, errorCode: 'HTTP_SERVER_ERROR' },
			'HTTP サーバーでエラーが起きました',
		),
	);
	appLogger.info({ host: config.host, port: config.port }, 'サーバーを起動しました');
	// Tailscale Serve の設定を案内する（§22.3）。設定は変更しない。確認の失敗で起動を止めない
	void tailscale
		.check()
		.then((status) => {
			const guidance = startupGuidance(status);
			appLogger[guidance.level](
				{
					tailscale: status.state,
					serve: status.serve,
					funnel: status.funnel,
					errorCode: guidance.errorCode,
				},
				guidance.message,
			);
		})
		.catch((error: unknown) =>
			appLogger.warn(
				{ err: error, errorCode: 'TAILSCALE_CHECK_FAILED' },
				'Tailscale の状態を確かめられませんでした',
			),
		);

	storage.start();
	recordingWorker.start();
	workerStarted = true;
	scheduler.start();
	channelMonitor.start();
	sleepPreventer.start();
	backups.start();
	autoDelete.start();
	notifier.start();

	let stopping: Promise<void> | undefined;
	function stop(signal: string): Promise<void> {
		stopping ??= (async () => {
			appLogger.info({ signal }, 'サーバーを停止します');
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			// SSE など開いたままの接続が残ると close が終わらないため、接続を切る
			server.closeAllConnections();
			scheduler.stop();
			autoDelete.stop();
			storage.stop();
			sleepPreventer.stop();
			// 監視の確認プロセスを止め、録画ジョブを作り終えてから録画ワーカーを止める
			await channelMonitor.stop();
			await Promise.all([closed, recordingWorker.shutdown(), backups.stop(), notifier.stop()]);
			database.close();
			releaseLock();
			appLogger.info('サーバーを停止しました');
			logFiles.close();
		})();
		return stopping;
	}
	return { config, stop };
}

/**
 * ロガーを通らずに標準エラー出力（launchd の stderr.log）へ書くエラーを、機密情報をマスクしてから出す（§15.8）。
 * ロガーと同じ maskValue を先に通し、キー名（password・apiKey・token・secret など）によるマスクも効かせる。
 * そのあと文字列にして、値のパターンでもう一度マスクする。メッセージ・スタック・cause は残す
 */
export function formatErrorForStderr(error: unknown): string {
	const masked = maskValue(error);
	return maskString(typeof masked === 'string' ? masked : inspect(masked, { depth: 4 }));
}

/** 直接実行されたときだけ起動する（テストからの import では起動しない） */
function isEntryPoint(): boolean {
	const entry = process.argv[1];
	return entry !== undefined && import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

/**
 * 再起動ループの抑制（要件定義 §16.1）。直近 10 分間に 5 回異常終了していれば、理由をログに残して false を返す。
 * 呼び出し側は終了コード 0 で終わる（launchd の KeepAlive は SuccessfulExit=false のため再起動しない）。
 * 記録を読み書きできないときは、抑制せずに起動する（常駐を止めない側に倒す）
 */
function passRestartGuard(env: NodeJS.ProcessEnv): boolean {
	let decision: ReturnType<typeof checkRestartGuard>;
	try {
		decision = checkRestartGuard(resolveAppPaths(env).runtimeDirectory);
	} catch (error) {
		console.error(
			'再起動の記録を読み書きできませんでした。回数を数えずに起動します',
			formatErrorForStderr(error),
		);
		return true;
	}
	if (decision.action === 'start' && !decision.corrupt) return true;

	const message =
		decision.action === 'stop'
			? `直近 ${RESTART_GUARD_LIMITS.windowMinutes} 分間に ${decision.abnormalExits} 回異常終了したため、起動をやめます。原因を確かめてから起動し直してください`
			: '';
	// ログを書けない（ディレクトリが無い・権限が無い）ことこそ起動失敗の典型例なので、
	// ログの作成に失敗しても判定は変えず、標準エラー出力だけに残す
	try {
		const logFiles = createLogDestination({
			directories: resolveLogDirectories(env),
			retentionDays: null,
			echo: process.stdout.isTTY ? process.stdout : undefined,
		});
		const logger = categoryLogger(createLogger({ destination: logFiles }), 'recovery');
		if (decision.corrupt) {
			logger.warn(
				{ errorCode: 'RESTART_HISTORY_INVALID' },
				'再起動の記録が読めないため、記録を作り直しました',
			);
		}
		if (decision.action === 'stop') {
			logger.error(
				{
					errorCode: 'RESTART_LOOP_DETECTED',
					abnormalExits: decision.abnormalExits,
					windowMinutes: RESTART_GUARD_LIMITS.windowMinutes,
				},
				message,
			);
		}
		logFiles.close();
	} catch (error) {
		console.error('ログを書けませんでした', formatErrorForStderr(error));
		if (decision.action === 'stop' && process.stdout.isTTY) console.error(message);
	}
	// launchd の標準エラー出力（StandardErrorPath）にも残す
	if (decision.action === 'stop' && !process.stdout.isTTY) console.error(message);
	return decision.action === 'start';
}

/** 正常に停止したことを記録する。失敗しても終了コードは変えない */
function markCleanExit(runtimeDirectory: string): void {
	try {
		recordCleanExit(runtimeDirectory);
	} catch (error) {
		console.error('正常に停止したことを記録できませんでした', formatErrorForStderr(error));
	}
}

if (isEntryPoint()) {
	// root では起動しない（§15.9）。再起動の記録・ログなどのファイルを作るより先に確かめる
	exitIfRoot();
	if (!passRestartGuard(process.env)) {
		process.exit(0);
	}
	startServer()
		.then(({ config, stop }) => {
			for (const signal of ['SIGTERM', 'SIGINT'] as const) {
				process.once(signal, () => {
					stop(signal).then(
						() => {
							markCleanExit(config.paths.runtimeDirectory);
							process.exit(0);
						},
						() => process.exit(1),
					);
				});
			}
		})
		.catch((error) => {
			console.error('サーバーを起動できませんでした', formatErrorForStderr(error));
			process.exit(1);
		});
}

/** FFmpeg と FFprobe がそろっていれば、録画後の結合と検証を有効にする（§7.7） */
function createPostProcessor(
	executables: { ffmpeg?: string; ffprobe?: string },
	appLogger: AppLogger,
): MediaPostProcessor | undefined {
	const { ffmpeg, ffprobe } = executables;
	if (!ffmpeg || !ffprobe) {
		appLogger.warn(
			{ errorCode: 'FFMPEG_NOT_FOUND' },
			'FFmpeg または FFprobe が見つからないため、録画後の結合と検証を行いません',
		);
		return undefined;
	}
	return createMediaPostProcessor({
		ffmpegPath: ffmpeg,
		ffprobePath: ffprobe,
		availableBytes: (directory) => {
			const stats = statfsSync(directory);
			return stats.bavail * stats.bsize;
		},
	});
}

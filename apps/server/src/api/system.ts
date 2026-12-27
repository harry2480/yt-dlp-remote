import {
	ACTIVE_RECORDING_STATUSES,
	type DependenciesResponse,
	type PowerStatusResponse,
	type StorageStatusResponse,
	type SystemInfoResponse,
} from '@app/shared';
import { count, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppDatabase } from '../database/client';
import { recordings } from '../database/schema';
import type { RequestIdVariables } from '../middleware/request-id';
import { readSettings } from '../services/settings-service';
import type { CapacityStatus } from '../storage/capacity';
import type { DependencyChecker } from '../system/dependencies';
import { sleepActivity } from '../system/sleep-activity';
import type { TailscaleChecker } from '../system/tailscale';
import { errorResponse } from './errors';

/**
 * システム API（要件定義 §11.5、api.md §5）。
 * 画面から Mac の状態を確かめるための読み取り専用の API。
 */
type SystemRoutesDeps = {
	db: AppDatabase;
	/** アプリのバージョン */
	appVersion?: string;
	/** プロセスの起動時刻 */
	startedAt?: Date;
	/** 録画データの保存先ルート */
	storageRoot?: string;
	checkStorage?: () => CapacityStatus;
	dependencies?: DependencyChecker;
	/** スリープ防止の状態（§16.3） */
	powerStatus?: () => PowerStatusResponse;
	/** Tailscale の状態（§11.5・§22.3）。認証の無い /health には出さない */
	tailscale?: TailscaleChecker;
	/** 公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）を設定しているか（§15.4） */
	publicOriginConfigured?: boolean;
	now?: () => Date;
};

export function createSystemRoutes(deps: SystemRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();
	const now = deps.now ?? (() => new Date());
	const startedAt = deps.startedAt ?? now();

	app.get('/', async (c) => {
		// CLI の確認は失敗しても「不明」で返る（例外を投げない）
		const tailscale = deps.tailscale ? await deps.tailscale.check() : null;
		const at = now();
		const activeRecordings =
			deps.db
				.select({ value: count() })
				.from(recordings)
				.where(inArray(recordings.status, [...ACTIVE_RECORDING_STATUSES]))
				.get()?.value ?? 0;
		return c.json<SystemInfoResponse>({
			version: deps.appVersion ?? null,
			serverTime: at.toISOString(),
			timezone: readSettings({ db: deps.db }).timezone,
			startedAt: startedAt.toISOString(),
			uptimeSeconds: Math.max(0, Math.floor((at.getTime() - startedAt.getTime()) / 1_000)),
			nodeVersion: process.version,
			platform: process.platform,
			activeRecordings,
			power: deps.powerStatus?.() ?? null,
			tailscale,
			publicOriginConfigured: deps.publicOriginConfigured ?? false,
		});
	});

	app.get('/storage', (c) => {
		if (!deps.checkStorage) {
			return errorResponse(c, 503, 'STORAGE_UNAVAILABLE', '保存先が設定されていません');
		}
		let status: CapacityStatus;
		try {
			status = deps.checkStorage();
		} catch (error) {
			c.get('logger')
				.child({ category: 'storage' })
				.error(
					{ err: error, errorCode: 'STORAGE_CHECK_FAILED' },
					'保存先の空き容量を確かめられませんでした',
				);
			return errorResponse(c, 503, 'STORAGE_CHECK_FAILED', '保存先の空き容量を確かめられません');
		}
		return c.json<StorageStatusResponse>({
			root: deps.storageRoot ?? null,
			freeBytes: status.freeBytes,
			minimumFreeBytes: status.minimumFreeBytes,
			requiredBytes: status.requiredBytes,
			workingBytes: status.workingBytes,
			canStartRecording: status.ok,
			belowMinimum: status.belowMinimum,
		});
	});

	app.get('/dependencies', async (c) => {
		// ?refresh=true で、使い回さずに確かめ直す（GET のまま。外部への送信や状態の変更はしない）
		const refresh = c.req.query('refresh') === 'true';
		const result = deps.dependencies ? await deps.dependencies.check(refresh) : null;
		return c.json<DependenciesResponse>({
			items: result?.items ?? [],
			checkedAt: result ? new Date(result.at).toISOString() : null,
			// 録画中に yt-dlp や FFmpeg を入れ替えると、動いている録画が壊れうる
			updateAllowed: !sleepActivity(deps.db).hasActiveRecordings,
		});
	});

	return app;
}

/**
 * ヘルスチェック（GET /api/v1/health）。監視や launchd の確認のため認証なしで応答する。
 * 応答は稼働状態だけにし、構成や内部の情報を含めない
 */
export function createHealthRoutes(deps: { db: AppDatabase }) {
	const app = new Hono();
	app.get('/', (c) => {
		try {
			// 認証なしで呼ばれるため、テーブルを走査しない軽い問い合わせで DB を確かめる
			deps.db.get(sql`select 1`);
		} catch {
			return c.json({ status: 'error' }, 503);
		}
		return c.json({ status: 'ok' });
	});
	return app;
}

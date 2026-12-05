import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { aliasedTable, and, asc, eq, gte, inArray, isNull, lte, or, type SQL } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { events, notificationOutbox, recordings, schedules } from '../database/schema';
import { type AppLogger, categoryLogger } from '../logging/logger';
import { readSettings } from '../services/settings-service';
import type { DiscordClient } from './discord-client';
import {
	buildNotification,
	type NotificationPolicy,
	type NotificationSource,
} from './notification-rules';
import type { SecretReader } from './webhook-secret';

/**
 * Discord 通知の Outbox（要件定義 §18.3、§9.9）。
 * - events（状態の変化と同じトランザクションで記録される）から通知の対象を拾い、notification_outbox に積む
 * - 録画処理とは別のタイマーで送る。送信の失敗・例外は録画に影響させない
 * - 失敗は指数的に間隔を空けて送り直す。Discord のレート制限（429）に従い、送信の間隔も空ける
 * - 同じ記録は一意制約で 1 回だけ積む。同じ内容（同じ録画の同じ種類など）は抑制の期間内に 1 回だけ送る
 */

const DESTINATION = 'discord';

/** Webhook URL が未登録のとき、確かめ直すまでの間隔 */
const MISSING_WEBHOOK_RETRY_MS = 5 * 60_000;

type OutboxStatus = 'pending' | 'sent' | 'failed' | 'suppressed' | 'skipped';

/** 通知の対象になりうる記録の種類（ほかの記録は拾わない） */
const NOTIFIABLE_EVENT_TYPES = [
	'schedule.created',
	'schedule.missed',
	'schedule.dispatched',
	'recording.status_changed',
	'recording.finished',
	'recording.quality_fallback',
	'recording.live_from_start_failed',
	'storage.insufficient',
];

type NotifierOptions = {
	db: AppDatabase;
	logger: AppLogger;
	client: DiscordClient;
	readWebhookUrl: SecretReader;
	now?: () => Date;
	/** 送信を確かめる間隔 */
	intervalMs?: number;
	/** 送信どうしの最小の間隔（Discord の Webhook は 1 分に 30 件まで） */
	minSendIntervalMs?: number;
	/** 送信を試みる回数の上限 */
	maxAttempts?: number;
	/** 送り直すまでの最初の待ち時間（以降は 2 倍ずつ、上限 maxRetryDelayMs） */
	initialRetryDelayMs?: number;
	maxRetryDelayMs?: number;
	/** 同じ内容の通知を抑える期間 */
	dedupeWindowMs?: number;
	/** 起動時に、この時間だけさかのぼって未通知の記録を拾う（停止の直前の記録を落とさない） */
	lookbackMs?: number;
	/** 予約の開始がこれ以上遅れたら知らせる */
	scheduleDelayThresholdMs?: number;
};

export function createNotifier(options: NotifierOptions) {
	const { db, client } = options;
	const logger = categoryLogger(options.logger, 'notification');
	const now = options.now ?? (() => new Date());
	const minSendIntervalMs = options.minSendIntervalMs ?? 2_000;
	const maxAttempts = options.maxAttempts ?? 5;
	const initialRetryDelayMs = options.initialRetryDelayMs ?? 30_000;
	const maxRetryDelayMs = options.maxRetryDelayMs ?? 30 * 60_000;
	const dedupeWindowMs = options.dedupeWindowMs ?? 10 * 60_000;
	const scheduleDelayThresholdMs = options.scheduleDelayThresholdMs ?? 5 * 60_000;

	/** これより前の記録は拾わない。通知を無効にしている間は進め続け、有効にしたときに過去の分を送らない */
	const lookbackMs = options.lookbackMs ?? 10 * 60_000;
	let since = new Date(now().getTime() - lookbackMs);
	/** レート制限で送信を止める期限 */
	let pausedUntil = 0;
	let lastSentAt = Number.NEGATIVE_INFINITY;
	let running: Promise<void> | null = null;
	let timer: NodeJS.Timeout | undefined;
	let warnedMissingWebhook = false;
	/** 停止の要求。送信のループと送信どうしの待ちを打ち切る */
	let stopping = false;
	const stopController = new AbortController();

	const scheduleOfRecording = aliasedTable(schedules, 'recording_schedule');

	const policy: NotificationPolicy = { scheduleDelayThresholdMs };

	/** 記録の通知に必要な情報を読む。outbox: 積んだ通知と突き合わせる方法 */
	function sourceRows(where: SQL | undefined, outbox: 'none' | 'missing' | 'existing' = 'none') {
		const base = db
			.select({
				eventId: events.id,
				eventType: events.eventType,
				payload: events.payload,
				createdAt: events.createdAt,
				recordingId: events.recordingId,
				scheduleId: events.scheduleId,
				recordingVideoId: recordings.videoId,
				recordingTitle: recordings.title,
				recordingNotify: recordings.notificationEnabled,
				recordingScheduleId: recordings.scheduleId,
				scheduleVideoId: schedules.videoId,
				scheduleNotify: schedules.notificationEnabled,
				recordingScheduleNotify: scheduleOfRecording.notificationEnabled,
			})
			.from(events)
			.leftJoin(recordings, eq(events.recordingId, recordings.id))
			.leftJoin(schedules, eq(events.scheduleId, schedules.id))
			.leftJoin(scheduleOfRecording, eq(recordings.scheduleId, scheduleOfRecording.id));
		const joined =
			outbox === 'none'
				? base
				: base[outbox === 'missing' ? 'leftJoin' : 'innerJoin'](
						notificationOutbox,
						and(
							eq(notificationOutbox.eventId, events.id),
							eq(notificationOutbox.destination, DESTINATION),
						),
					);
		return joined.where(where);
	}

	type SourceRow = ReturnType<ReturnType<typeof sourceRows>['all']>[number];

	function toSource(row: SourceRow): NotificationSource {
		return {
			eventType: row.eventType,
			payload: row.payload,
			recordingId: row.recordingId,
			scheduleId: row.scheduleId ?? row.recordingScheduleId,
			videoId: row.recordingVideoId ?? row.scheduleVideoId,
			title: row.recordingTitle,
		};
	}

	/** 録画・予約ごとの「通知する」設定。どれかで無効にしていれば送らない */
	function notifyEnabled(row: SourceRow): boolean {
		return (
			row.recordingNotify !== false &&
			row.scheduleNotify !== false &&
			row.recordingScheduleNotify !== false
		);
	}

	/** 新しい記録を Outbox に積む。抑制・対象外も積んでおき、同じ記録を何度も調べない */
	function enqueue(): void {
		const at = now();
		const rows = sourceRows(
			and(
				inArray(events.eventType, NOTIFIABLE_EVENT_TYPES),
				gte(events.createdAt, since),
				isNull(notificationOutbox.id),
			),
			'missing',
		)
			.orderBy(asc(events.createdAt))
			.all();
		// 拾う範囲を進める。同期の DB 処理の間にほかの記録は書かれないため、lookback の余裕があれば取りこぼさない
		since = new Date(Math.max(since.getTime(), at.getTime() - lookbackMs));
		if (rows.length === 0) return;

		// 抑制の期間内に積んだ（送った・送る予定の）通知の内容
		const recent = new Set(
			sourceRows(
				and(
					inArray(notificationOutbox.status, ['pending', 'sent']),
					gte(events.createdAt, new Date(at.getTime() - dedupeWindowMs)),
				),
				'existing',
			)
				.all()
				.map((row) => buildNotification(toSource(row), policy)?.dedupeKey)
				.filter((key): key is string => key !== undefined),
		);

		db.transaction((tx) => {
			for (const row of rows) {
				const notification = notifyEnabled(row) ? buildNotification(toSource(row), policy) : null;
				let status: OutboxStatus = 'pending';
				if (!notification) status = 'skipped';
				else if (recent.has(notification.dedupeKey)) status = 'suppressed';
				else recent.add(notification.dedupeKey);
				tx.insert(notificationOutbox)
					.values({
						id: randomUUID(),
						eventId: row.eventId,
						destination: DESTINATION,
						status,
						attemptCount: 0,
						nextRetryAt: status === 'pending' ? at : null,
					})
					// 一意制約（event_id, destination）で同じ記録を二重に積まない
					.onConflictDoNothing()
					.run();
			}
		});
	}

	function retryDelay(attempt: number): number {
		return Math.min(maxRetryDelayMs, initialRetryDelayMs * 2 ** Math.max(0, attempt - 1));
	}

	/** 送る時期が来た通知を順に送る */
	async function deliver(): Promise<void> {
		const due = db
			.select({
				id: notificationOutbox.id,
				eventId: notificationOutbox.eventId,
				attemptCount: notificationOutbox.attemptCount,
			})
			.from(notificationOutbox)
			.where(
				and(
					eq(notificationOutbox.destination, DESTINATION),
					eq(notificationOutbox.status, 'pending'),
					or(isNull(notificationOutbox.nextRetryAt), lte(notificationOutbox.nextRetryAt, now())),
				),
			)
			.orderBy(asc(notificationOutbox.nextRetryAt))
			.limit(20)
			.all();
		// レート制限で止めている間は、Keychain も読まない
		if (due.length === 0 || now().getTime() < pausedUntil) return;

		const webhookUrl = await options.readWebhookUrl();
		for (const item of due) {
			if (stopping || now().getTime() < pausedUntil) return;
			const row = sourceRows(eq(events.id, item.eventId)).get();
			const notification = row ? buildNotification(toSource(row), policy) : null;
			// 積んだ後に「通知する」を無効にした場合も送らない
			if (!notification || !row || !notifyEnabled(row)) {
				db.update(notificationOutbox)
					.set({ status: 'skipped', nextRetryAt: null })
					.where(eq(notificationOutbox.id, item.id))
					.run();
				continue;
			}
			if (!webhookUrl) {
				if (!warnedMissingWebhook) {
					logger.warn(
						{ errorCode: 'WEBHOOK_NOT_CONFIGURED' },
						'Discord の Webhook URL が Keychain に登録されていません',
					);
					warnedMissingWebhook = true;
				}
				// 登録されるまで回数に数えずに待つ（登録前に通知を打ち切らない）
				db.update(notificationOutbox)
					.set({
						nextRetryAt: new Date(now().getTime() + MISSING_WEBHOOK_RETRY_MS),
						lastError: 'WEBHOOK_NOT_CONFIGURED',
					})
					.where(eq(notificationOutbox.id, item.id))
					.run();
				continue;
			}
			warnedMissingWebhook = false;
			// 送信の間隔を空ける（レート制限に掛からないように）
			const wait = lastSentAt + minSendIntervalMs - now().getTime();
			if (wait > 0) {
				try {
					await sleep(wait, undefined, { signal: stopController.signal });
				} catch {
					return;
				}
			}
			lastSentAt = now().getTime();
			let result: Awaited<ReturnType<DiscordClient['send']>>;
			try {
				result = await client.send(webhookUrl, notification.message);
			} catch {
				result = { ok: false, permanent: false, code: 'SEND_FAILED' };
			}
			if (result.ok) {
				db.update(notificationOutbox)
					.set({
						status: 'sent',
						sentAt: now(),
						attemptCount: item.attemptCount + 1,
						nextRetryAt: null,
						lastError: null,
					})
					.where(eq(notificationOutbox.id, item.id))
					.run();
				continue;
			}
			if (result.retryAfterMs !== undefined) {
				// レート制限：回数に数えず、待ち時間が過ぎるまで送信を止める
				pausedUntil = now().getTime() + result.retryAfterMs;
				db.update(notificationOutbox)
					.set({ nextRetryAt: new Date(pausedUntil), lastError: result.code })
					.where(eq(notificationOutbox.id, item.id))
					.run();
				logger.warn(
					{ errorCode: 'NOTIFICATION_RATE_LIMITED', retryAfterMs: result.retryAfterMs },
					'Discord のレート制限のため送信を待ちます',
				);
				return;
			}
			fail(item, result.code, result.permanent);
		}
	}

	function fail(item: { id: string; attemptCount: number }, code: string, permanent: boolean) {
		const attempt = item.attemptCount + 1;
		const giveUp = permanent || attempt >= maxAttempts;
		db.update(notificationOutbox)
			.set({
				status: giveUp ? 'failed' : 'pending',
				attemptCount: attempt,
				nextRetryAt: giveUp ? null : new Date(now().getTime() + retryDelay(attempt)),
				lastError: code,
			})
			.where(eq(notificationOutbox.id, item.id))
			.run();
		// エラーコードだけを残す（URL や応答本文は残さない）
		const log = giveUp ? logger.error.bind(logger) : logger.warn.bind(logger);
		log(
			{ errorCode: 'NOTIFICATION_FAILED', reason: code, attempt, outboxId: item.id },
			giveUp
				? '通知を送れませんでした（再送を打ち切りました）'
				: '通知を送れませんでした（後で送り直します）',
		);
	}

	/** 1 回分の処理。前の処理が終わっていなければ待つ（並行して送らない） */
	function tick(): Promise<void> {
		if (running) return running;
		if (stopping) return Promise.resolve();
		running = (async () => {
			try {
				const settings = readSettings({ db });
				if (!settings.discord_notification) {
					since = now();
					// 無効の間は送らない。積んであった通知も、後で有効にしたときに遅れて送らない
					db.update(notificationOutbox)
						.set({ status: 'skipped', nextRetryAt: null })
						.where(
							and(
								eq(notificationOutbox.destination, DESTINATION),
								eq(notificationOutbox.status, 'pending'),
							),
						)
						.run();
					return;
				}
				enqueue();
				await deliver();
			} catch (error) {
				// 通知の失敗で録画やサーバーを止めない（§18.3）
				logger.error({ err: error, errorCode: 'NOTIFIER_FAILED' }, '通知の処理に失敗しました');
			} finally {
				running = null;
			}
		})();
		return running;
	}

	return {
		tick,
		start() {
			if (timer) return;
			timer = setInterval(() => void tick(), options.intervalMs ?? 5_000);
			timer.unref?.();
			void tick();
		},
		/** 止める。送信中の処理が終わるのを待つ */
		async stop() {
			stopping = true;
			stopController.abort();
			if (timer) clearInterval(timer);
			timer = undefined;
			await running;
		},
	};
}

import { randomUUID } from 'node:crypto';
import type { ServerEvent } from '@app/shared';
import { and, asc, eq, lte } from 'drizzle-orm';
import { type AppDatabase, isActiveVideoConflict } from '../database/client';
import { events, recordings, schedules } from '../database/schema';
import { type AppLogger, categoryLogger } from '../logging/logger';
import { DEFAULT_MISSED_SCHEDULE_GRACE_MS, decideDispatch } from './dispatch-policy';

/**
 * 予約スケジューラー（要件定義 §6.1〜6.4、§9.11）。
 * SQLite を予約の正本とし、メモリ上のタイマーは「DB を確認するきっかけ」にだけ使う。
 * 周期ごとに開始日時を過ぎた scheduled の予約を読み、トランザクションの中で
 * dispatched へ変えると同時に録画ジョブを作る。recordings.schedule_id の一意制約により、
 * 同じ予約から録画ジョブが二重に作られることはない。
 */

type ScheduleRow = typeof schedules.$inferSelect;

type SchedulerOptions = {
	db: AppDatabase;
	logger: AppLogger;
	/** DB を確認する間隔（scheduler_interval、既定 1 秒） */
	intervalMs?: number;
	/** 遅延実行の許容時間（missed_schedule_grace、既定 30 分） */
	missedGraceMs?: number;
	/** 録画ジョブを作ったことを録画ワーカーへ知らせる（ポーリングを待たずに起動させる） */
	onDispatched?: (recordingId: string) => void;
	/** 予約・録画の変化を SSE へ流す（§14） */
	publish?: (event: ServerEvent) => void;
	now?: () => Date;
	newId?: () => string;
};

type Scheduler = {
	start(): void;
	/** 待たずに 1 回確認する */
	tick(): void;
	stop(): void;
};

type DispatchOutcome =
	| { kind: 'dispatched'; recordingId: string; delayMs: number }
	| { kind: 'missed'; reason: 'grace_exceeded' | 'end_passed' }
	| { kind: 'failed' }
	| { kind: 'skipped' };

export function createScheduler(options: SchedulerOptions): Scheduler {
	const { db } = options;
	const logger = categoryLogger(options.logger, 'scheduler');
	const intervalMs = options.intervalMs ?? 1_000;
	const missedGraceMs = options.missedGraceMs ?? DEFAULT_MISSED_SCHEDULE_GRACE_MS;
	const now = options.now ?? (() => new Date());
	const newId = options.newId ?? randomUUID;
	let timer: NodeJS.Timeout | undefined;
	/** 予約ごとの連続失敗回数。失敗し続ける予約で毎秒エラーログを出さないために使う */
	const failureCounts = new Map<string, number>();

	function publish(event: ServerEvent): void {
		try {
			options.publish?.(event);
		} catch (error) {
			logger.warn(
				{ err: error, errorCode: 'EVENT_PUBLISH_FAILED' },
				'イベントの通知に失敗しました',
			);
		}
	}

	function recordScheduleEvent(
		tx: Pick<AppDatabase, 'insert'>,
		scheduleId: string,
		eventType: string,
		payload: unknown,
		at: Date,
		severity = 'info',
	) {
		tx.insert(events)
			.values({
				id: newId(),
				scheduleId,
				eventType,
				severity,
				payload: JSON.stringify(payload),
				createdAt: at,
			})
			.run();
	}

	/** 予約を排他的に取得し、録画ジョブを作るか missed にする。1 件の予約につき 1 つのトランザクション */
	function dispatchOne(scheduleId: string, at: Date): DispatchOutcome {
		return db.transaction((tx): DispatchOutcome => {
			const schedule = tx
				.select()
				.from(schedules)
				.where(and(eq(schedules.id, scheduleId), eq(schedules.status, 'scheduled')))
				.get();
			// 取消・変更や他の取得で、既に scheduled でなくなっている
			if (!schedule) return { kind: 'skipped' };
			const decision = decideDispatch(schedule, at, missedGraceMs);
			if (decision.action === 'wait') return { kind: 'skipped' };
			if (decision.action === 'miss') {
				claim(tx, schedule, 'missed', at);
				recordScheduleEvent(
					tx,
					schedule.id,
					'schedule.missed',
					{ reason: decision.reason, scheduledAt: schedule.scheduledAt.toISOString() },
					at,
					'warning',
				);
				return { kind: 'missed', reason: decision.reason };
			}
			if (!claim(tx, schedule, 'dispatched', at)) return { kind: 'skipped' };
			const recordingId = newId();
			tx.insert(recordings)
				.values({
					id: recordingId,
					scheduleId: schedule.id,
					videoId: schedule.videoId,
					sourceUrl: schedule.sourceUrl,
					status: 'queued',
					requestedQuality: schedule.quality,
					liveFromStart: schedule.liveFromStart,
					waitForLive: schedule.waitForLive,
					maxWaitSeconds: schedule.maxWaitSeconds,
					endType: schedule.endType,
					endAt: schedule.endAt,
					durationSeconds: schedule.durationSeconds,
					outputDirectory: schedule.outputDirectory,
					notificationEnabled: schedule.notificationEnabled,
					requestedAt: at,
					createdAt: at,
					updatedAt: at,
				})
				.run();
			tx.insert(events)
				.values({
					id: newId(),
					recordingId,
					scheduleId: schedule.id,
					eventType: 'recording.requested',
					severity: 'info',
					payload: JSON.stringify({ videoId: schedule.videoId, scheduleId: schedule.id }),
					createdAt: at,
				})
				.run();
			recordScheduleEvent(
				tx,
				schedule.id,
				'schedule.dispatched',
				{ recordingId, delayMs: decision.delayMs },
				at,
			);
			return { kind: 'dispatched', recordingId, delayMs: decision.delayMs };
		});
	}

	/** scheduled のときだけ状態を変える。変えられなければ false（他の取得が先に変えた） */
	function claim(
		tx: Pick<AppDatabase, 'update'>,
		schedule: ScheduleRow,
		status: 'dispatched' | 'missed' | 'failed',
		at: Date,
	): boolean {
		return (
			tx
				.update(schedules)
				.set({ status, updatedAt: at })
				.where(and(eq(schedules.id, schedule.id), eq(schedules.status, 'scheduled')))
				.run().changes === 1
		);
	}

	/** 同じ動画の録画が既に動いているなどで録画ジョブを作れなかった予約を failed にする（§10.1） */
	function markFailed(scheduleId: string, at: Date): boolean {
		return db.transaction((tx) => {
			const schedule = tx.select().from(schedules).where(eq(schedules.id, scheduleId)).get();
			if (!schedule || !claim(tx, schedule, 'failed', at)) return false;
			recordScheduleEvent(
				tx,
				scheduleId,
				'schedule.failed',
				{ reason: 'active_video_conflict' },
				at,
				'error',
			);
			return true;
		});
	}

	function tick(): void {
		const at = now();
		let due: { id: string }[];
		try {
			due = db
				.select({ id: schedules.id })
				.from(schedules)
				.where(and(eq(schedules.status, 'scheduled'), lte(schedules.scheduledAt, at)))
				.orderBy(asc(schedules.scheduledAt))
				.all();
		} catch (error) {
			logger.error({ err: error, errorCode: 'SCHEDULE_READ_FAILED' }, '予約の確認に失敗しました');
			return;
		}
		for (const { id } of due) {
			const scheduleLogger = logger.child({ scheduleId: id });
			let outcome: DispatchOutcome;
			try {
				outcome = dispatchOne(id, at);
			} catch (error) {
				if (!isActiveVideoConflict(error)) {
					// 次の周期でやり直す。許容時間を過ぎれば missed になる。ログは初回と 60 回ごとに出す
					const failures = (failureCounts.get(id) ?? 0) + 1;
					failureCounts.set(id, failures);
					if (failures === 1 || failures % 60 === 0) {
						scheduleLogger.error(
							{ err: error, errorCode: 'SCHEDULE_DISPATCH_FAILED', failures },
							'予約の実行に失敗しました',
						);
					}
					continue;
				}
				try {
					outcome = markFailed(id, at) ? { kind: 'failed' } : { kind: 'skipped' };
				} catch (markError) {
					scheduleLogger.error(
						{ err: markError, errorCode: 'SCHEDULE_DISPATCH_FAILED' },
						'予約の失敗の記録に失敗しました',
					);
					continue;
				}
			}
			failureCounts.delete(id);
			switch (outcome.kind) {
				case 'dispatched':
					scheduleLogger.info(
						{ recordingId: outcome.recordingId, delayMs: outcome.delayMs },
						'予約から録画ジョブを作りました',
					);
					publish({ type: 'schedule.dispatched', data: { scheduleId: id, status: 'dispatched' } });
					publish({
						type: 'recording.created',
						data: { recordingId: outcome.recordingId, status: 'queued' },
					});
					try {
						options.onDispatched?.(outcome.recordingId);
					} catch (error) {
						scheduleLogger.warn(
							{ err: error, errorCode: 'WORKER_NOTIFY_FAILED' },
							'録画ワーカーへの通知に失敗しました',
						);
					}
					break;
				case 'missed':
					scheduleLogger.warn(
						{ reason: outcome.reason },
						'実行期限を過ぎた予約を missed にしました',
					);
					publish({ type: 'schedule.updated', data: { scheduleId: id, status: 'missed' } });
					break;
				case 'failed':
					scheduleLogger.error(
						{ errorCode: 'ACTIVE_VIDEO_CONFLICT' },
						'同じ動画の録画が動いているため、予約から録画ジョブを作れませんでした',
					);
					publish({ type: 'schedule.updated', data: { scheduleId: id, status: 'failed' } });
					break;
				case 'skipped':
					break;
			}
		}
	}

	return {
		start() {
			if (timer) return;
			timer = setInterval(tick, intervalMs);
			tick();
		},
		tick,
		stop() {
			if (timer) clearInterval(timer);
			timer = undefined;
		},
	};
}

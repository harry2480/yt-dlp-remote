import { randomUUID } from 'node:crypto';
import type { ServerEvent } from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { events, recordings, schedules } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createScheduler } from '../../../src/scheduler/scheduler';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { createMockEngine, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const AT = new Date('2026-12-20T10:00:00.000Z');
const MINUTE = 60_000;

describe('予約スケジューラー', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let worker: RecordingWorker | undefined;
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream });

	beforeEach(() => {
		t = createTempDatabase();
	});

	afterEach(async () => {
		await worker?.shutdown();
		worker = undefined;
		t.dispose();
	});

	function insertSchedule(
		n: number,
		options: { scheduledAt?: Date; endAt?: Date; status?: 'scheduled' | 'cancelled' } = {},
	): string {
		const id = randomUUID();
		const videoId = `schedTest${String(n).padStart(2, '0')}`;
		const now = new Date(AT.getTime() - 60 * MINUTE);
		t.db
			.insert(schedules)
			.values({
				id,
				videoId,
				sourceUrl: `https://www.youtube.com/watch?v=${videoId}`,
				scheduledAt: options.scheduledAt ?? AT,
				status: options.status ?? 'scheduled',
				triggerType: 'time',
				quality: '720p',
				liveFromStart: false,
				waitForLive: false,
				maxWaitSeconds: null,
				endType: options.endAt ? 'end_at' : 'duration',
				endAt: options.endAt ?? null,
				durationSeconds: options.endAt ? null : 600,
				outputDirectory: null,
				notificationEnabled: true,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		return id;
	}

	function schedule(id: string) {
		return t.db.select().from(schedules).where(eq(schedules.id, id)).get();
	}

	function recordingsOf(scheduleId: string) {
		return t.db.select().from(recordings).where(eq(recordings.scheduleId, scheduleId)).all();
	}

	function setup(clock: { now: Date }, extra: Partial<Parameters<typeof createScheduler>[0]> = {}) {
		const dispatched: string[] = [];
		const published: ServerEvent[] = [];
		const scheduler = createScheduler({
			db: t.db,
			logger,
			now: () => clock.now,
			onDispatched: (id) => dispatched.push(id),
			publish: (event) => published.push(event),
			...extra,
		});
		return { scheduler, dispatched, published };
	}

	it('開始日時の前は録画ジョブを作らない', () => {
		const clock = { now: new Date(AT.getTime() - 1) };
		const { scheduler } = setup(clock);
		const id = insertSchedule(1);
		scheduler.tick();
		expect(schedule(id)?.status).toBe('scheduled');
		expect(recordingsOf(id)).toHaveLength(0);
	});

	it('開始日時になったら dispatched にして、予約の内容で録画ジョブを作り、ワーカーへ知らせる', () => {
		const clock = { now: AT };
		const { scheduler, dispatched, published } = setup(clock);
		const id = insertSchedule(1);
		scheduler.tick();
		expect(schedule(id)?.status).toBe('dispatched');
		const jobs = recordingsOf(id);
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({
			status: 'queued',
			videoId: 'schedTest01',
			requestedQuality: '720p',
			liveFromStart: false,
			endType: 'duration',
			durationSeconds: 600,
			notificationEnabled: true,
			requestedAt: AT,
		});
		expect(dispatched).toEqual([jobs[0]?.id]);
		expect(published).toEqual([
			{ type: 'schedule.dispatched', data: { scheduleId: id, status: 'dispatched' } },
			{ type: 'recording.created', data: { recordingId: jobs[0]?.id, status: 'queued' } },
		]);
	});

	it('dispatched にした予約は、別のスケジューラーが確認しても二度処理しない', () => {
		const clock = { now: AT };
		const first = setup(clock);
		const second = setup(clock);
		const id = insertSchedule(1);
		first.scheduler.tick();
		second.scheduler.tick();
		first.scheduler.tick();
		expect(recordingsOf(id)).toHaveLength(1);
		expect([...first.dispatched, ...second.dispatched]).toHaveLength(1);
	});

	it('recordings.schedule_id の一意制約で、同じ予約の録画ジョブは 1 件に限られる', () => {
		const id = insertSchedule(1);
		const now = new Date();
		const insert = () =>
			t.db
				.insert(recordings)
				.values({
					id: randomUUID(),
					scheduleId: id,
					videoId: `other${randomUUID().slice(0, 6)}`,
					sourceUrl: 'https://www.youtube.com/watch?v=schedTest01',
					status: 'completed',
					requestedQuality: '720p',
					liveFromStart: false,
					waitForLive: false,
					endType: 'stream_end',
					notificationEnabled: false,
					requestedAt: now,
					createdAt: now,
					updatedAt: now,
				})
				.run();
		insert();
		expect(insert).toThrow(/UNIQUE constraint failed: recordings\.schedule_id/);
	});

	it('取り消した予約は実行しない', () => {
		const clock = { now: AT };
		const { scheduler } = setup(clock);
		const id = insertSchedule(1, { status: 'cancelled' });
		scheduler.tick();
		expect(schedule(id)?.status).toBe('cancelled');
		expect(recordingsOf(id)).toHaveLength(0);
	});

	it('開始日時から 30 分以内なら遅延実行する', () => {
		const clock = { now: new Date(AT.getTime() + 30 * MINUTE) };
		const { scheduler } = setup(clock);
		const id = insertSchedule(1);
		scheduler.tick();
		expect(schedule(id)?.status).toBe('dispatched');
		expect(recordingsOf(id)).toHaveLength(1);
	});

	it('開始日時から 30 分を超えた予約は missed にし、events に記録する', () => {
		const clock = { now: new Date(AT.getTime() + 31 * MINUTE) };
		const { scheduler, published } = setup(clock);
		const id = insertSchedule(1);
		scheduler.tick();
		expect(schedule(id)?.status).toBe('missed');
		expect(recordingsOf(id)).toHaveLength(0);
		const recorded = t.db.select().from(events).where(eq(events.scheduleId, id)).all();
		expect(recorded.map((e) => e.eventType)).toEqual(['schedule.missed']);
		expect(JSON.parse(recorded[0]?.payload ?? '{}')).toMatchObject({ reason: 'grace_exceeded' });
		expect(published).toEqual([
			{ type: 'schedule.updated', data: { scheduleId: id, status: 'missed' } },
		]);
	});

	it('許容時間は設定値で変えられる', () => {
		const clock = { now: new Date(AT.getTime() + 10 * MINUTE) };
		const { scheduler } = setup(clock, { missedGraceMs: 5 * MINUTE });
		const id = insertSchedule(1);
		scheduler.tick();
		expect(schedule(id)?.status).toBe('missed');
	});

	it('終了時刻を過ぎた予約は実行せず missed にする', () => {
		const clock = { now: new Date(AT.getTime() + 5 * MINUTE) };
		const { scheduler } = setup(clock);
		const id = insertSchedule(1, { endAt: new Date(AT.getTime() + 5 * MINUTE) });
		scheduler.tick();
		expect(schedule(id)?.status).toBe('missed');
		const recorded = t.db.select().from(events).where(eq(events.scheduleId, id)).get();
		expect(JSON.parse(recorded?.payload ?? '{}')).toMatchObject({ reason: 'end_passed' });
	});

	it('同じ動画の録画が動いていて録画ジョブを作れない予約は failed にする', () => {
		const clock = { now: AT };
		const { scheduler, dispatched, published } = setup(clock);
		const id = insertSchedule(1);
		// 予約の登録後に、同じ動画の録画が別経路で動き始めた状況（トリガーを経由しない）
		t.sqlite.exec('DROP TRIGGER recordings_active_video_guard_insert');
		const now = new Date();
		t.db
			.insert(recordings)
			.values({
				id: randomUUID(),
				videoId: 'schedTest01',
				sourceUrl: 'https://www.youtube.com/watch?v=schedTest01',
				status: 'recording',
				requestedQuality: '720p',
				liveFromStart: false,
				waitForLive: false,
				endType: 'stream_end',
				notificationEnabled: false,
				requestedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		scheduler.tick();
		expect(schedule(id)?.status).toBe('failed');
		expect(recordingsOf(id)).toHaveLength(0);
		expect(dispatched).toEqual([]);
		const recorded = t.db.select().from(events).where(eq(events.scheduleId, id)).all();
		expect(recorded.map((e) => e.eventType)).toEqual(['schedule.failed']);
		expect(published).toEqual([
			{ type: 'schedule.updated', data: { scheduleId: id, status: 'failed' } },
		]);
	});

	it('予約の開始日時から 2 秒以内に録画プロセスを起動する', async () => {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine('long'),
			logger,
			storageRoot: t.dir,
			// ワーカーの周期では間に合わない間隔にして、スケジューラーからの通知で起動することを確かめる
			pollIntervalMs: 60_000,
			retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 },
		});
		const scheduledAt = new Date(Date.now() + 300);
		const id = insertSchedule(1, { scheduledAt });
		// 既定の周期（1 秒）で動かす
		const scheduler = createScheduler({
			db: t.db,
			logger,
			onDispatched: () => worker?.tick(),
		});
		scheduler.start();
		try {
			// 録画プロセスの OS 上の開始時刻（ps で記録した値）で測る
			const attempt = await waitFor(
				() =>
					t.sqlite.prepare('select process_started_at from recording_attempts limit 1').get() as
						| { process_started_at: number | null }
						| undefined,
				(row) => typeof row?.process_started_at === 'number',
			);
			// ps の開始時刻は秒単位で切り捨てられる（実際より早く見える）ため、上限の確認としては安全側
			expect(
				(attempt?.process_started_at ?? Number.POSITIVE_INFINITY) - scheduledAt.getTime(),
			).toBeLessThan(2_000);
		} finally {
			scheduler.stop();
		}
	});
});

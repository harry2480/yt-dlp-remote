import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { events, recordings, schedules } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, type MockScenario, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

/** 動画 ID（11 文字）を番号から作る */
function videoId(n: number) {
	return `queueTest${String(n).padStart(2, '0')}`;
}

const RUNNING = ['waiting', 'starting', 'recording'];

describe('同時録画数の制御と待機キュー', () => {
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

	function setup(options: {
		maxConcurrent: number;
		missedGraceMs?: number;
		scenario?: MockScenario;
		retryDelayMs?: number;
	}) {
		const { scenario = 'long', retryDelayMs, ...workerOptions } = options;
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine(scenario),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			gracefulStopTimeoutMs: 5_000,
			retryPolicy:
				retryDelayMs === undefined
					? { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 }
					: { maxAttempts: 1, initialDelayMs: retryDelayMs, maxDelayMs: retryDelayMs },
			...workerOptions,
		});
		return createApp({
			db: t.db,
			logger,
			onRecordingQueued: () => worker?.tick(),
			onRecordingStopRequested: (id) => void worker?.requestStop(id),
		});
	}

	/** 待機キューに録画ジョブを直接登録する（予約由来のジョブは予約も作る） */
	function enqueue(
		n: number,
		options: { scheduled?: boolean; endAt?: Date; requestedAt?: Date } = {},
	): string {
		const now = new Date();
		const requestedAt = options.requestedAt ?? now;
		let scheduleId: string | null = null;
		if (options.scheduled) {
			scheduleId = randomUUID();
			t.db
				.insert(schedules)
				.values({
					id: scheduleId,
					videoId: videoId(n),
					sourceUrl: `https://www.youtube.com/watch?v=${videoId(n)}`,
					scheduledAt: requestedAt,
					status: 'dispatched',
					triggerType: 'time',
					quality: '1080p',
					liveFromStart: true,
					waitForLive: false,
					maxWaitSeconds: null,
					endType: 'stream_end',
					endAt: null,
					durationSeconds: null,
					outputDirectory: null,
					notificationEnabled: false,
					createdAt: now,
					updatedAt: now,
				})
				.run();
		}
		const id = randomUUID();
		t.db
			.insert(recordings)
			.values({
				id,
				scheduleId,
				videoId: videoId(n),
				sourceUrl: `https://www.youtube.com/watch?v=${videoId(n)}`,
				status: 'queued',
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endType: options.endAt ? 'end_at' : 'stream_end',
				endAt: options.endAt ?? null,
				notificationEnabled: false,
				requestedAt,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		return id;
	}

	function status(id: string) {
		return t.db.select().from(recordings).where(eq(recordings.id, id)).get()?.status;
	}

	function runningCount() {
		return t.db
			.select()
			.from(recordings)
			.all()
			.filter((r) => RUNNING.includes(r.status)).length;
	}

	it('同時録画数の上限を超えて起動せず、残りは queued のまま待機する', async () => {
		setup({ maxConcurrent: 3 });
		const ids = [1, 2, 3, 4, 5].map((n) => enqueue(n));
		worker?.start();
		await waitFor(runningCount, (count) => count === 3);
		// 取得の周期を何度か回しても上限を超えない
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(runningCount()).toBe(3);
		expect(ids.map(status).filter((s) => s === 'queued')).toHaveLength(2);
	});

	it('待機中のジョブがあっても、実行中の録画を中断しない', async () => {
		const app = setup({ maxConcurrent: 1 });
		const first = enqueue(1);
		worker?.start();
		await waitFor(
			() => status(first),
			(s) => s === 'recording',
		);
		// 予約由来のジョブ（優先して取り出される）を後から登録しても、実行中の録画は続く
		const second = enqueue(2, { scheduled: true });
		worker?.tick();
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(status(first)).toBe('recording');
		expect(status(second)).toBe('queued');
		// 実行中の録画を止めると、待機中のジョブが起動する
		const res = await app.request(`/api/v1/recordings/${first}/stop`, {
			method: 'POST',
			headers: authenticatedHeaders(t.db),
		});
		expect(res.status).toBe(202);
		await waitFor(
			() => status(second),
			(s) => s === 'recording',
		);
	});

	it('空きができたら、予約由来のジョブを即時録画より先に起動する', async () => {
		const app = setup({ maxConcurrent: 1 });
		const first = enqueue(1);
		worker?.start();
		await waitFor(
			() => status(first),
			(s) => s === 'recording',
		);
		// 即時録画を先に登録し、予約由来のジョブを後から登録する
		const instant = enqueue(2);
		const scheduled = enqueue(3, { scheduled: true });
		await app.request(`/api/v1/recordings/${first}/stop`, {
			method: 'POST',
			headers: authenticatedHeaders(t.db),
		});
		await waitFor(
			() => status(scheduled),
			(s) => s === 'recording',
		);
		expect(status(instant)).toBe('queued');
	});

	it('待機期限を過ぎたジョブは起動せず missed にする', async () => {
		setup({ maxConcurrent: 1, missedGraceMs: 300 });
		const first = enqueue(1);
		worker?.start();
		await waitFor(
			() => status(first),
			(s) => s === 'recording',
		);
		const waiting = enqueue(2);
		await waitFor(
			() => status(waiting),
			(s) => s === 'missed',
		);
		expect(t.db.select().from(recordings).where(eq(recordings.id, waiting)).get()).toMatchObject({
			errorCode: 'QUEUE_WAIT_EXPIRED',
		});
		expect(status(first)).toBe('recording');
	});

	it('終了時刻を過ぎたジョブは、空き枠があっても起動せず missed にする', async () => {
		setup({ maxConcurrent: 3 });
		const ended = enqueue(1, { endAt: new Date(Date.now() - 1_000) });
		worker?.tick();
		await waitFor(
			() => status(ended),
			(s) => s === 'missed',
		);
		expect(t.db.select().from(recordings).where(eq(recordings.id, ended)).get()).toMatchObject({
			errorCode: 'END_TIME_PASSED',
			finishedAt: expect.any(Date),
		});
	});

	it('再試行を待っているジョブの枠を、待機キューのジョブに渡さない', async () => {
		setup({ maxConcurrent: 1, scenario: 'network-error', retryDelayMs: 400 });
		const first = enqueue(1);
		worker?.start();
		await waitFor(
			() => status(first),
			(s) => s === 'retrying',
		);
		const waiting = enqueue(2);
		worker?.tick();
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(status(waiting)).toBe('queued');
		// 再試行が終わって枠が空いてから、待機中のジョブを起動する
		await waitFor(
			() => status(first),
			(s) => s === 'failed',
		);
		await waitFor(
			() => status(waiting),
			(s) => s !== 'queued',
		);
	});

	it('待機中のジョブを取り消しても、次の候補を起動する', async () => {
		const app = setup({ maxConcurrent: 1 });
		const first = enqueue(1);
		worker?.start();
		await waitFor(
			() => status(first),
			(s) => s === 'recording',
		);
		const cancelled = enqueue(2, { scheduled: true });
		const next = enqueue(3);
		const headers = authenticatedHeaders(t.db);
		expect(
			(await app.request(`/api/v1/recordings/${cancelled}/stop`, { method: 'POST', headers }))
				.status,
		).toBe(202);
		expect(status(cancelled)).toBe('cancelled');
		await app.request(`/api/v1/recordings/${first}/stop`, { method: 'POST', headers });
		await waitFor(
			() => status(next),
			(s) => s === 'recording',
		);
	});

	it('missed にしたジョブは終了イベントを記録する', async () => {
		setup({ maxConcurrent: 1 });
		const ended = enqueue(1, { endAt: new Date(Date.now() - 1_000) });
		worker?.tick();
		await waitFor(
			() => status(ended),
			(s) => s === 'missed',
		);
		const finished = t.db
			.select()
			.from(events)
			.where(eq(events.recordingId, ended))
			.all()
			.filter((e) => e.eventType === 'recording.finished');
		expect(finished).toHaveLength(1);
	});
});

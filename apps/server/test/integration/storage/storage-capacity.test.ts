import { randomUUID } from 'node:crypto';
import type { ServerEvent } from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { events, recordings } from '../../../src/database/schema';
import { createEventBus } from '../../../src/events/event-bus';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { type CapacityStatus, evaluateCapacity } from '../../../src/storage/capacity';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const GB = 1024 ** 3;

/** 空き容量を差し替えられる監視（ファイルシステムの値を注入する） */
function fakeStorage(initialFreeBytes: number) {
	let freeBytes = initialFreeBytes;
	let last: CapacityStatus | null = null;
	return {
		setFree(bytes: number) {
			freeBytes = bytes;
		},
		/** 毎回その時点の値を確かめる */
		current() {
			last = evaluateCapacity({ freeBytes, minimumFreeBytes: 10 * GB, workingBytes: 0 });
			return last;
		},
		latest: () => last,
	};
}

describe('保存先の容量不足', () => {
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

	function status(id: string) {
		return t.db.select().from(recordings).where(eq(recordings.id, id)).get();
	}

	function enqueue(): string {
		const now = new Date();
		const id = randomUUID();
		t.db
			.insert(recordings)
			.values({
				id,
				videoId: 'storageTest',
				sourceUrl: 'https://www.youtube.com/watch?v=storageTest',
				status: 'queued',
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endType: 'stream_end',
				notificationEnabled: false,
				requestedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		return id;
	}

	function startWorker(storage: ReturnType<typeof fakeStorage>) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine('long'),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			gracefulStopTimeoutMs: 5_000,
			retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 },
			storage,
		});
		worker.start();
	}

	it('空き容量が最低空き容量未満なら、録画 API は 507 を返し、events に記録する', async () => {
		const storage = fakeStorage(5 * GB);
		const bus = createEventBus();
		const published: ServerEvent[] = [];
		bus.subscribe((event) => published.push(event));
		const app = createApp({ db: t.db, logger, storage, eventBus: bus });
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
		});
		expect(res.status).toBe(507);
		expect(await res.json()).toMatchObject({
			error: { code: 'STORAGE_FULL', details: { freeBytes: 5 * GB, requiredBytes: 10 * GB } },
		});
		expect(t.db.select().from(recordings).all()).toHaveLength(0);
		const recorded = t.db
			.select()
			.from(events)
			.all()
			.filter((e) => e.eventType === 'storage.insufficient');
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.severity).toBe('error');
		expect(published).toEqual([
			{
				type: 'system.storage_warning',
				data: { freeBytes: 5 * GB, minimumFreeBytes: 10 * GB, requiredBytes: 10 * GB },
			},
		]);
	});

	it('容量不足の間も、URL の誤りは 400 で返し、容量不足として記録しない', async () => {
		const app = createApp({ db: t.db, logger, storage: fakeStorage(5 * GB) });
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: 'https://example.com/watch?v=dQw4w9WgXcQ' }),
		});
		expect(res.status).toBe(400);
		expect(t.db.select().from(events).all()).toHaveLength(0);
	});

	it('空き容量を確かめられなければ 503 を返す', async () => {
		const storage = {
			current: () => {
				throw new Error('statfs failed');
			},
		};
		const app = createApp({ db: t.db, logger, storage });
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
		});
		expect(res.status).toBe(503);
		expect(await res.json()).toMatchObject({ error: { code: 'STORAGE_CHECK_FAILED' } });
	});

	it('空き容量が足りれば録画を受け付ける', async () => {
		const app = createApp({ db: t.db, logger, storage: fakeStorage(20 * GB) });
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
		});
		expect(res.status).toBe(202);
	});

	it('容量不足の間は録画を始めず、切り替わりの 1 回だけ events に記録し、回復したら始める', async () => {
		const storage = fakeStorage(5 * GB);
		const id = enqueue();
		startWorker(storage);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(status(id)?.status).toBe('queued');
		expect(
			t.db
				.select()
				.from(events)
				.all()
				.filter((e) => e.eventType === 'storage.insufficient'),
		).toHaveLength(1);
		storage.setFree(20 * GB);
		await waitFor(
			() => status(id)?.status,
			(s) => s === 'recording',
		);
	});

	it('録画中は、作業領域の分だけ足りなくても最低空き容量を下回るまでは止めない', async () => {
		const storage = fakeStorage(20 * GB);
		const id = enqueue();
		startWorker(storage);
		await waitFor(
			() => status(id)?.status,
			(s) => s === 'recording',
		);
		// 最低空き容量（10GB）ちょうど：新しい録画は始めないが、実行中の録画は続ける
		storage.setFree(10 * GB);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(status(id)?.status).toBe('recording');
	});

	it('録画中に容量不足になったら、実行中の録画を disk_full で正常に終わらせる', async () => {
		const storage = fakeStorage(20 * GB);
		const id = enqueue();
		startWorker(storage);
		await waitFor(
			() => status(id)?.status,
			(s) => s === 'recording',
		);
		// 書き込みが進んでから容量不足を検出する
		await new Promise((resolve) => setTimeout(resolve, 200));
		storage.setFree(1 * GB);
		const result = await waitFor(
			() => status(id),
			(r) => ['completed', 'partial', 'failed'].includes(r?.status ?? ''),
		);
		expect(result?.stopReason).toBe('disk_full');
		// 録画済みのデータは削除せずに残す
		expect(result?.status).toBe('partial');
	});
});

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import {
	events,
	recordingAttempts,
	recordingFiles,
	recordings,
} from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { createMockEngine, type MockScenario, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const VIDEO = 'dQw4w9WgXcQ';
const URL_INPUT = `https://youtu.be/${VIDEO}?si=share`;

describe('即時録画 API と録画ワーカー', () => {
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

	function setup(
		scenario: MockScenario,
		env: Record<string, string> = {},
		retry = { maxAttempts: 0 },
	) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine(scenario, env),
			logger,
			workDirectory: path.join(t.dir, 'temporary'),
			pollIntervalMs: 50,
			retryPolicy: { initialDelayMs: 10, maxDelayMs: 40, ...retry },
		});
		const app = createApp({ db: t.db, logger, onRecordingQueued: () => worker?.tick() });
		return app;
	}

	function post(app: ReturnType<typeof setup>, body: unknown) {
		return app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
	}

	function recording(id: string) {
		return t.db.select().from(recordings).where(eq(recordings.id, id)).get();
	}

	function statusHistory(id: string) {
		return t.db
			.select()
			.from(events)
			.where(eq(events.recordingId, id))
			.orderBy(asc(events.createdAt))
			.all()
			.filter((e) => e.eventType === 'recording.status_changed')
			.map((e) => (JSON.parse(e.payload ?? '{}') as { to: string }).to);
	}

	describe('POST /api/v1/recordings', () => {
		it('正規化した URL で登録し、202 と録画ジョブ ID を返す', async () => {
			const app = createApp({ db: t.db, logger });
			const res = await post(app, { url: URL_INPUT, waitForLive: false });
			expect(res.status).toBe(202);
			const body = (await res.json()) as { id: string; status: string };
			expect(body.status).toBe('queued');
			expect(recording(body.id)).toMatchObject({
				videoId: VIDEO,
				sourceUrl: `https://www.youtube.com/watch?v=${VIDEO}`,
				status: 'queued',
				requestedQuality: '1080p',
				endType: 'stream_end',
			});
			expect(res.headers.get('X-Request-Id')).toBeTruthy();
		});

		it('同じ動画の未完了の録画があれば 409 を返す', async () => {
			const app = createApp({ db: t.db, logger });
			expect((await post(app, { url: URL_INPUT })).status).toBe(202);
			const res = await post(app, { url: `https://www.youtube.com/watch?v=${VIDEO}` });
			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({ error: { code: 'RECORDING_CONFLICT' } });
		});

		it('対応していない URL は 400 を返す', async () => {
			const app = createApp({ db: t.db, logger });
			const res = await post(app, { url: 'https://example.com/watch?v=dQw4w9WgXcQ' });
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: 'INVALID_YOUTUBE_URL', details: { reason: 'unsupported_host' } },
			});
			expect(t.db.select().from(recordings).all()).toHaveLength(0);
		});

		it('入力形式が不正なら 400 を返す', async () => {
			const app = createApp({ db: t.db, logger });
			expect((await post(app, { url: URL_INPUT, quality: '8k' })).status).toBe(400);
			const res = await app.request('/api/v1/recordings', { method: 'POST', body: 'not json' });
			expect(res.status).toBe(400);
		});
	});

	describe('録画ワーカー', () => {
		it('queued のジョブを starting → recording → processing → completed と進める', async () => {
			const app = setup('normal', { MOCK_YTDLP_DURATION_MS: '150' });
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};

			const done = await waitFor(
				() => recording(id),
				(r) => r?.status === 'completed',
			);
			expect(done).toMatchObject({ stopReason: 'stream_ended', errorCode: null });
			expect(done?.startedAt).toBeInstanceOf(Date);
			expect(done?.finishedAt).toBeInstanceOf(Date);
			expect(statusHistory(id)).toEqual(['starting', 'recording', 'processing', 'completed']);

			const [attempt] = t.db
				.select()
				.from(recordingAttempts)
				.where(eq(recordingAttempts.recordingId, id))
				.all();
			expect(attempt).toMatchObject({ attemptNumber: 1, exitCode: 0, status: 'succeeded' });
			expect(attempt?.processId).toBeGreaterThan(0);
			const files = t.db
				.select()
				.from(recordingFiles)
				.where(eq(recordingFiles.recordingId, id))
				.all();
			expect(files).toHaveLength(1);
			expect(files[0]).toMatchObject({ fileType: 'video', containerFormat: 'mp4' });
		});

		it('配信開始待ちのジョブは waiting を経て録画を始める', async () => {
			const app = setup('delayed-start', {
				MOCK_YTDLP_DELAY_MS: '150',
				MOCK_YTDLP_DURATION_MS: '100',
			});
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: true })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'completed',
			);
			expect(statusHistory(id)).toEqual(['waiting', 'recording', 'processing', 'completed']);
		});

		it('API は録画の完了を待たずに応答する', async () => {
			const app = setup('long');
			const startedAt = Date.now();
			const res = await post(app, { url: URL_INPUT, waitForLive: false });
			expect(res.status).toBe(202);
			expect(Date.now() - startedAt).toBeLessThan(1_000);
			const { id } = (await res.json()) as { id: string };

			// 応答後も録画は続いている
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'recording',
			);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(recording(id)?.status).toBe('recording');
		});

		it('異常終了したジョブは部分ファイルを残して failed になる', async () => {
			const app = setup('crash');
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			const failed = await waitFor(
				() => recording(id),
				(r) => r?.status === 'failed',
			);
			expect(failed).toMatchObject({ stopReason: 'process_error', errorCode: 'PROCESS_ERROR' });
			expect(failed?.errorMessage).toContain('ERROR: mock');

			const files = t.db
				.select()
				.from(recordingFiles)
				.where(eq(recordingFiles.recordingId, id))
				.all();
			expect(files.map((f) => f.fileType)).toEqual(['partial']);
			expect(existsSync(files[0]?.filePath ?? '')).toBe(true);
		});

		it('一時的な障害は再試行し、上限に達したら終える', async () => {
			const app = setup('network-error', {}, { maxAttempts: 2 });
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			const failed = await waitFor(
				() => recording(id),
				(r) => r?.status === 'failed',
			);
			expect(failed).toMatchObject({ retryCount: 2, stopReason: 'network_error' });
			expect(
				t.db.select().from(recordingAttempts).where(eq(recordingAttempts.recordingId, id)).all(),
			).toHaveLength(3);
			expect(statusHistory(id)).toEqual([
				'starting',
				'recording',
				'retrying',
				'starting',
				'recording',
				'retrying',
				'starting',
				'recording',
				'failed',
			]);
			// 試行ごとに別ディレクトリへ保存し、前の部分ファイルを上書きしない
			expect(readdirSync(path.join(t.dir, 'temporary', id)).sort()).toEqual([
				'attempt-1',
				'attempt-2',
				'attempt-3',
			]);
		});

		it('終了処理では録画プロセスを止め、ジョブを中断として記録する', async () => {
			const app = setup('long');
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'recording',
			);
			await worker?.shutdown();
			const after = recording(id);
			expect(after?.stopReason).toBe('host_shutdown');
			expect(['partial', 'interrupted']).toContain(after?.status);
		});
	});
});

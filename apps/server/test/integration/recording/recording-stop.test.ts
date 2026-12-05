import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { recordingAttempts, recordings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import {
	createPsProcessInspector,
	type ProcessInspector,
} from '../../../src/recording/process-identity';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, type MockScenario, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const URL_INPUT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

describe('録画停止 API', () => {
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
		scenario: MockScenario | undefined,
		options: {
			gracefulStopTimeoutMs?: number;
			processInspector?: ProcessInspector;
			retry?: { maxAttempts: number; initialDelayMs?: number; maxDelayMs?: number };
		} = {},
	) {
		if (scenario) {
			worker = createRecordingWorker({
				db: t.db,
				engine: createMockEngine(scenario),
				logger,
				storageRoot: t.dir,
				pollIntervalMs: 50,
				gracefulStopTimeoutMs: options.gracefulStopTimeoutMs ?? 5_000,
				processInspector: options.processInspector,
				retryPolicy: {
					initialDelayMs: 10,
					maxDelayMs: 40,
					...(options.retry ?? { maxAttempts: 0 }),
				},
			});
		}
		return createApp({
			db: t.db,
			logger,
			onRecordingQueued: () => worker?.tick(),
			onRecordingStopRequested: (id) => void worker?.requestStop(id),
		});
	}

	async function create(app: ReturnType<typeof setup>) {
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: URL_INPUT, waitForLive: false }),
		});
		return ((await res.json()) as { id: string }).id;
	}

	function stop(app: ReturnType<typeof setup>, id: string) {
		return app.request(`/api/v1/recordings/${id}/stop`, {
			method: 'POST',
			headers: authenticatedHeaders(t.db),
		});
	}

	function recording(id: string) {
		return t.db.select().from(recordings).where(eq(recordings.id, id)).get();
	}

	function attempts(id: string) {
		return t.db.select().from(recordingAttempts).where(eq(recordingAttempts.recordingId, id)).all();
	}

	function waitStatus(id: string, status: string, timeoutMs?: number) {
		return waitFor(
			() => recording(id),
			(r) => r?.status === status,
			timeoutMs,
		);
	}

	it('録画中のジョブを stopping にし、SIGINT で終了したら completed・user_requested にする', async () => {
		const app = setup('long');
		const id = await create(app);
		await waitStatus(id, 'recording');
		await new Promise((resolve) => setTimeout(resolve, 100));

		const res = await stop(app, id);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ id, status: 'stopping' });
		expect(recording(id)?.stopRequestedAt).toBeInstanceOf(Date);

		const done = await waitStatus(id, 'completed');
		expect(done).toMatchObject({ stopReason: 'user_requested', errorCode: null });
		expect(attempts(id)).toHaveLength(1);
		expect(attempts(id)[0]?.exitSignal).toBeNull();
	});

	it('猶予時間内に終了しない場合だけ SIGKILL をプロセスグループへ送る', async () => {
		const app = setup('ignore-sigint', { gracefulStopTimeoutMs: 300 });
		const id = await create(app);
		await waitStatus(id, 'recording');
		await new Promise((resolve) => setTimeout(resolve, 100));

		const stoppedAt = Date.now();
		expect((await stop(app, id)).status).toBe(202);
		// 猶予時間より前には終了しない
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(recording(id)?.status).toBe('stopping');

		const done = await waitFor(
			() => recording(id),
			(r) => r?.status === 'completed' || r?.status === 'partial',
		);
		expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(300);
		expect(done?.stopReason).toBe('user_requested');
		expect(attempts(id)[0]?.exitSignal).toBe('SIGKILL');
	});

	it('プロセス開始時刻が一致しない場合はシグナルを送らない', async () => {
		const real = createPsProcessInspector();
		let calls = 0;
		const inspector: ProcessInspector = {
			async inspect(pid) {
				calls++;
				const actual = await real.inspect(pid);
				// 起動時の記録の後は、PID が別のプロセスに再利用されたように見せる
				return calls === 1 || actual.state !== 'running'
					? actual
					: { state: 'running', startedAt: new Date(actual.startedAt.getTime() + 60_000) };
			},
		};
		const app = setup('long', { processInspector: inspector, gracefulStopTimeoutMs: 200 });
		const id = await create(app);
		await waitStatus(id, 'recording');

		expect((await stop(app, id)).status).toBe(202);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(recording(id)?.status).toBe('stopping');
		expect(JSON.stringify(log.lines())).toContain('PROCESS_MISMATCH');

		// 後片付け：照合できないプロセスは終了処理でも止まらないため、テストから止める
		const pid = attempts(id)[0]?.processGroupId;
		if (pid) process.kill(-pid, 'SIGKILL');
	});

	it('停止したジョブは、一時的な障害でも自動で再試行しない', async () => {
		const app = setup('long', { retry: { maxAttempts: 3 } });
		const id = await create(app);
		await waitStatus(id, 'recording');
		await new Promise((resolve) => setTimeout(resolve, 100));
		await stop(app, id);
		await waitStatus(id, 'completed');
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(attempts(id)).toHaveLength(1);
		expect(recording(id)?.retryCount).toBe(0);
	});

	it('再試行の待機中に停止したジョブは、再起動せずに確定する', async () => {
		const app = setup('network-error', {
			retry: { maxAttempts: 3, initialDelayMs: 5_000, maxDelayMs: 5_000 },
		});
		const id = await create(app);
		await waitStatus(id, 'retrying');
		expect((await stop(app, id)).status).toBe(202);
		const done = await waitFor(
			() => recording(id),
			(r) => r?.status !== 'stopping' && r?.status !== 'retrying',
		);
		// 部分ファイル（.part）しか無いため failed になる
		expect(done).toMatchObject({ status: 'failed', stopReason: 'user_requested' });
		expect(attempts(id)).toHaveLength(1);
	});

	it('実行前のジョブは cancelled にする', async () => {
		const app = setup(undefined);
		const id = await create(app);
		const res = await stop(app, id);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ id, status: 'cancelled' });
		expect(recording(id)).toMatchObject({ status: 'cancelled', stopReason: 'user_requested' });
	});

	it('終了済みのジョブは 409、存在しないジョブは 404、未認証は 401', async () => {
		const app = setup(undefined);
		const id = await create(app);
		await stop(app, id);
		const conflict = await stop(app, id);
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toMatchObject({ error: { code: 'RECORDING_NOT_STOPPABLE' } });
		expect((await stop(app, 'missing')).status).toBe(404);
		const unauthenticated = await app.request(`/api/v1/recordings/${id}/stop`, {
			method: 'POST',
			headers: { Origin: 'http://localhost' },
		});
		expect(unauthenticated.status).toBe(401);
	});

	it('停止要求を重ねて送っても同じ結果を返す', async () => {
		const app = setup('long');
		const id = await create(app);
		await waitStatus(id, 'recording');
		await new Promise((resolve) => setTimeout(resolve, 100));
		const [a, b] = await Promise.all([stop(app, id), stop(app, id)]);
		expect([a.status, b.status]).toEqual([202, 202]);
		await waitStatus(id, 'completed');
	});

	it('ps で開始時刻を調べられない場合も、子プロセスのハンドルを根拠に停止できる', async () => {
		const inspector: ProcessInspector = { inspect: async () => ({ state: 'error' }) };
		const app = setup('long', { processInspector: inspector });
		const id = await create(app);
		await waitStatus(id, 'recording');
		await new Promise((resolve) => setTimeout(resolve, 100));
		await stop(app, id);
		await waitStatus(id, 'completed');
		expect(attempts(id)[0]).toMatchObject({ status: 'stopped', processStartedAt: null });
		expect(JSON.stringify(log.lines())).toContain('PROCESS_START_TIME_UNKNOWN');
	});

	it('起動直後に終了処理をしても、録画プロセスを止める', async () => {
		let release: (() => void) | undefined;
		const real = createPsProcessInspector();
		let first = true;
		const inspector: ProcessInspector = {
			async inspect(pid) {
				if (first) {
					first = false;
					// 起動時の開始時刻の取得を遅らせ、その間に終了処理を始める
					await new Promise<void>((resolve) => {
						release = resolve;
					});
				}
				return real.inspect(pid);
			},
		};
		const app = setup('long', { processInspector: inspector, gracefulStopTimeoutMs: 2_000 });
		const id = await create(app);
		await waitFor(
			() => release,
			(value) => value !== undefined,
		);
		const shutdown = worker?.shutdown();
		release?.();
		await shutdown;
		worker = undefined;
		const after = recording(id);
		expect(after?.stopReason).toBe('host_shutdown');
		expect(['partial', 'interrupted']).toContain(after?.status);
	});
});

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { recordingAttempts, recordings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, type MockScenario, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const VIDEO = 'endCond0001';
const TERMINAL = ['completed', 'partial', 'failed', 'cancelled', 'interrupted', 'missed'];

describe('録画の終了条件と最大録画時間', () => {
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
		options: {
			env?: Record<string, string>;
			maxRecordingDurationMs?: number;
			retryDelayMs?: number;
			pollIntervalMs?: number;
		} = {},
	) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine(scenario, options.env),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: options.pollIntervalMs ?? 50,
			gracefulStopTimeoutMs: 5_000,
			maxRecordingDurationMs: options.maxRecordingDurationMs,
			retryPolicy:
				options.retryDelayMs === undefined
					? { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 }
					: {
							maxAttempts: 3,
							initialDelayMs: options.retryDelayMs,
							maxDelayMs: options.retryDelayMs,
						},
		});
		return createApp({
			db: t.db,
			logger,
			onRecordingQueued: () => worker?.tick(),
			onRecordingStopRequested: (id) => void worker?.requestStop(id),
		});
	}

	function enqueue(options: {
		endType: 'stream_end' | 'end_at' | 'duration' | 'manual';
		endAt?: Date;
		durationSeconds?: number;
		waitForLive?: boolean;
	}): string {
		const now = new Date();
		const id = randomUUID();
		t.db
			.insert(recordings)
			.values({
				id,
				videoId: VIDEO,
				sourceUrl: `https://www.youtube.com/watch?v=${VIDEO}`,
				status: 'queued',
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: options.waitForLive ?? false,
				endType: options.endType,
				endAt: options.endAt ?? null,
				durationSeconds: options.durationSeconds ?? null,
				notificationEnabled: false,
				requestedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		worker?.start();
		return id;
	}

	function finished(id: string) {
		return waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
			(r) => TERMINAL.includes(r?.status ?? ''),
		);
	}

	it('配信終了まで（stream_end）は、配信が終わったら stream_ended で終える', async () => {
		setup('normal');
		const id = enqueue({ endType: 'stream_end' });
		expect(await finished(id)).toMatchObject({ status: 'completed', stopReason: 'stream_ended' });
	});

	it('終了時刻指定（end_at）は、終了時刻に scheduled_end で止める', async () => {
		setup('long');
		// 模擬録画エンジンが録画を始めてから終了時刻が来るよう、余裕を持たせる
		const id = enqueue({ endType: 'end_at', endAt: new Date(Date.now() + 1_500) });
		const result = await finished(id);
		expect(result).toMatchObject({ status: 'completed', stopReason: 'scheduled_end' });
		expect(result?.stopRequestedAt).toBeInstanceOf(Date);
	});

	it('録画時間指定（duration）は、実際の録画開始から数えて duration_limit で止める', async () => {
		// 配信開始まで 600ms 待つ。登録時点から数えると、録画開始の前に止めてしまう
		setup('delayed-start', {
			env: { MOCK_YTDLP_DELAY_MS: '600', MOCK_YTDLP_DURATION_MS: '10000' },
		});
		const id = enqueue({ endType: 'duration', durationSeconds: 1, waitForLive: true });
		const result = await finished(id);
		expect(result).toMatchObject({ status: 'completed', stopReason: 'duration_limit' });
		const startedAt = result?.startedAt?.getTime() ?? 0;
		const stoppedAt = result?.stopRequestedAt?.getTime() ?? 0;
		expect(stoppedAt - startedAt).toBeGreaterThanOrEqual(1_000);
		expect(stoppedAt - (result?.requestedAt.getTime() ?? 0)).toBeGreaterThanOrEqual(1_500);
	});

	it('手動停止（manual）は、利用者の停止で user_requested として終える', async () => {
		const app = setup('long', { maxRecordingDurationMs: 60_000 });
		const id = enqueue({ endType: 'manual' });
		await waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get()?.status,
			(s) => s === 'recording',
		);
		// 手動停止では、時間が経っても自動では止めない
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(t.db.select().from(recordings).where(eq(recordings.id, id)).get()?.status).toBe(
			'recording',
		);
		await app.request(`/api/v1/recordings/${id}/stop`, {
			method: 'POST',
			headers: authenticatedHeaders(t.db),
		});
		expect(await finished(id)).toMatchObject({ status: 'completed', stopReason: 'user_requested' });
	});

	it('最大録画時間に達したら maximum_duration で止める', async () => {
		setup('long', { maxRecordingDurationMs: 400 });
		const id = enqueue({ endType: 'stream_end' });
		expect(await finished(id)).toMatchObject({
			status: 'completed',
			stopReason: 'maximum_duration',
		});
	});

	it('配信開始を待っている間に終了時刻を過ぎたら、scheduled_end で止める', async () => {
		setup('delayed-start', { env: { MOCK_YTDLP_DELAY_MS: '10000' } });
		const id = enqueue({ endType: 'end_at', endAt: new Date(Date.now() + 400), waitForLive: true });
		const result = await finished(id);
		expect(result?.stopReason).toBe('scheduled_end');
		expect(result?.startedAt).toBeNull();
		// 録画が始まらず有効なファイルも無いため、現状は failed で確定する。
		// 配信開始待ちの期限切れの扱い（missed にするかどうか）は #37 で決める
		expect(result?.status).toBe('failed');
	});

	it('再試行の待機が終了時刻を越える場合は、再試行せずに障害の理由で終える', async () => {
		setup('network-error', { retryDelayMs: 10_000 });
		const id = enqueue({ endType: 'end_at', endAt: new Date(Date.now() + 5_000) });
		const result = await finished(id);
		expect(result?.stopReason).toBe('network_error');
		const attempts = t.db
			.select()
			.from(recordingAttempts)
			.where(eq(recordingAttempts.recordingId, id))
			.all();
		expect(attempts).toHaveLength(1);
	});

	it('期限を過ぎてから取得の周期で止める前にプロセスが障害で終わっても、終了条件の理由で確定する', async () => {
		// 取得の周期を長くして、周期による停止が間に合わない状況を作る
		setup('network-error', { maxRecordingDurationMs: 1, pollIntervalMs: 60_000, retryDelayMs: 10 });
		const id = enqueue({ endType: 'stream_end' });
		const result = await finished(id);
		expect(result?.stopReason).toBe('maximum_duration');
		expect(result?.retryCount).toBe(0);
	});
});

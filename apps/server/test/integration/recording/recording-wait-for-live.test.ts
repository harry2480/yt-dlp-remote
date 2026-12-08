import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { events, recordingAttempts, recordings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, type MockScenario, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

/** 動画 ID（11 文字）を番号から作る */
function videoId(n: number) {
	return `waitLiveT${String(n).padStart(2, '0')}`;
}

describe('配信開始待機（FR-003）', () => {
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
		extra: Partial<Parameters<typeof createRecordingWorker>[0]> = {},
	) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine(scenario),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			gracefulStopTimeoutMs: 1_000,
			retryPolicy: { maxAttempts: 2, initialDelayMs: 10, maxDelayMs: 40 },
			...extra,
		});
		return createApp({
			db: t.db,
			logger,
			onRecordingQueued: () => worker?.tick(),
			onRecordingStopRequested: (id) => void worker?.requestStop(id),
		});
	}

	async function post(app: ReturnType<typeof setup>, n: number) {
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({
				url: `https://www.youtube.com/watch?v=${videoId(n)}`,
				waitForLive: true,
			}),
		});
		expect(res.status).toBe(202);
		return ((await res.json()) as { id: string }).id;
	}

	function recording(id: string) {
		return t.db.select().from(recordings).where(eq(recordings.id, id)).get();
	}

	function statusHistory(id: string) {
		return t.db
			.select()
			.from(events)
			.where(eq(events.recordingId, id))
			.orderBy(asc(events.createdAt), sql`rowid`)
			.all()
			.filter((e) => e.eventType === 'recording.status_changed')
			.map((e) => (JSON.parse(e.payload ?? '{}') as { to: string }).to);
	}

	it('最大待機時間までに配信が始まらなければ、待機をやめて missed にする', async () => {
		const app = setup('never-live', { maxLiveWaitMs: 300 });
		const id = await post(app, 1);
		const finished = await waitFor(
			() => recording(id),
			(r) => r?.status === 'missed',
		);
		expect(finished).toMatchObject({ errorCode: 'LIVE_WAIT_EXPIRED', retryCount: 0 });
		expect(statusHistory(id)).toEqual(['waiting', 'missed']);
	});

	it('配信開始の待機中に停止すると、SIGKILL を待たずにすぐ取り消す', async () => {
		// 待機中の SIGINT で終わらない実際の yt-dlp と同じ模擬。SIGINT を送っていたら猶予時間（10 秒）まで終わらない
		const app = setup('never-live', { gracefulStopTimeoutMs: 10_000 });
		const id = await post(app, 9);
		await waitFor(
			() => recording(id),
			(r) => r?.status === 'waiting',
		);
		// 録画プロセスが起動して待機に入ってから止める（起動前の停止は別の経路で止まる）
		await waitFor(
			() => log.lines().filter((line) => line.recordingId === id),
			(lines) => lines.some((line) => line.msg === '録画プロセスを起動しました'),
		);
		await new Promise((resolve) => setTimeout(resolve, 500));
		const stopRequestedAt = Date.now();
		const res = await app.request(`/api/v1/recordings/${id}/stop`, {
			method: 'POST',
			headers: authenticatedHeaders(t.db),
		});
		expect(res.status).toBe(202);
		const finished = await waitFor(
			() => recording(id),
			(r) => r?.status === 'cancelled',
		);
		expect(Date.now() - stopRequestedAt).toBeLessThan(5_000);
		expect(finished).toMatchObject({ stopReason: 'user_requested' });
		const killed = log
			.lines()
			.filter((line) => line.recordingId === id)
			.some((line) => String(line.msg).includes('SIGKILL'));
		expect(killed).toBe(false);
	});

	it('認証要求で終わった録画は再試行せず failed にする', async () => {
		const app = setup('auth-required');
		const id = await post(app, 2);
		const finished = await waitFor(
			() => recording(id),
			(r) => r?.status === 'failed',
		);
		expect(finished?.retryCount).toBe(0);
		expect(finished?.errorMessage).toContain('Sign in to confirm');
		const attempts = t.db
			.select()
			.from(recordingAttempts)
			.where(eq(recordingAttempts.recordingId, id))
			.all();
		expect(attempts).toHaveLength(1);
	});

	it('待機の上限を超えた配信開始待ちは queued のまま待ち、録画の枠は使わない', async () => {
		const app = setup('never-live', {
			maxLiveWaitMs: 60_000,
			maxConcurrent: 1,
			maxConcurrentWaiting: 2,
		});
		const ids = [await post(app, 3), await post(app, 4), await post(app, 5)];
		await waitFor(
			() => ids.map((id) => recording(id)?.status),
			(statuses) => statuses.filter((status) => status === 'waiting').length === 2,
		);
		// 待機の枠が空くのを待つため、3 件目は missed にもならず queued のまま
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(ids.map((id) => recording(id)?.status).sort()).toEqual(['queued', 'waiting', 'waiting']);
	});

	it('配信開始前に再試行しても、最初に待機に入った時点からの最大待機時間で missed にする', async () => {
		const app = setup('never-live-flaky', { maxLiveWaitMs: 500 });
		const id = await post(app, 6);
		const finished = await waitFor(
			() => recording(id),
			(r) => r?.status === 'missed',
			3_000,
		);
		expect(finished).toMatchObject({ errorCode: 'LIVE_WAIT_EXPIRED', retryCount: 1 });
		expect(statusHistory(id)).toEqual(['waiting', 'retrying', 'starting', 'missed']);
	});
});

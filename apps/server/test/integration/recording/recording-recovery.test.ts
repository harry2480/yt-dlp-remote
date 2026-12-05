import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RecordingStatus } from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import {
	events,
	recordingAttempts,
	recordingFiles,
	recordings,
	schedules,
} from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import {
	createPsProcessInspector,
	type ProcessInspection,
	type ProcessInspector,
} from '../../../src/recording/process-identity';
import { createScheduler } from '../../../src/scheduler/scheduler';
import { temporaryAttemptDirectory } from '../../../src/storage/layout';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const PROCESS_STARTED_AT = new Date('2026-12-05T10:00:00Z');

function videoId(n: number) {
	return `recoverT${String(n).padStart(3, '0')}`;
}

/** PID ごとの ps の結果を差し替えられる照合 */
function fakeInspector(initial: Record<number, ProcessInspection>) {
	const states = new Map(Object.entries(initial).map(([pid, state]) => [Number(pid), state]));
	const inspector: ProcessInspector = {
		inspect: async (pid) => states.get(pid) ?? { state: 'not_found' },
	};
	return { inspector, set: (pid: number, state: ProcessInspection) => states.set(pid, state) };
}

describe('再起動時の復旧', () => {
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

	function createWorker(options: {
		inspector?: ProcessInspector;
		signals?: { pgid: number; signal: string }[];
		onSignal?: (pgid: number, signal: 'SIGINT' | 'SIGKILL') => void;
		gracefulStopTimeoutMs?: number;
		realSignals?: boolean;
		groupAlive?: (pgid: number) => boolean;
	}) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine('normal'),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			gracefulStopTimeoutMs: options.gracefulStopTimeoutMs ?? 300,
			recoveryPollIntervalMs: 20,
			orphanKillWaitMs: 100,
			retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 10 },
			processInspector: options.inspector,
			// 実在するプロセスグループを見ないよう、既定では残っていないものとする
			isProcessGroupAlive: options.realSignals ? undefined : (options.groupAlive ?? (() => false)),
			signalProcessGroup: options.realSignals
				? undefined
				: (pgid, signal) => {
						options.signals?.push({ pgid, signal });
						options.onSignal?.(pgid, signal);
					},
		});
		return worker;
	}

	/** 前回の起動で実行中だったジョブを作る。試行の記録と一時ファイルも作る */
	function insertActive(
		n: number,
		options: {
			status?: RecordingStatus;
			attempt?: { processId: number | null; processStartedAt: Date | null } | null;
			file?: boolean;
		} = {},
	): { id: string; tempFile?: string } {
		const id = randomUUID();
		const now = new Date();
		t.db
			.insert(recordings)
			.values({
				id,
				videoId: videoId(n),
				sourceUrl: `https://www.youtube.com/watch?v=${videoId(n)}`,
				status: options.status ?? 'recording',
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endType: 'stream_end',
				notificationEnabled: false,
				requestedAt: now,
				startedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const attempt =
			options.attempt === undefined
				? { processId: 50_000 + n, processStartedAt: PROCESS_STARTED_AT }
				: options.attempt;
		if (!attempt) return { id };
		t.db
			.insert(recordingAttempts)
			.values({
				id: randomUUID(),
				recordingId: id,
				attemptNumber: 1,
				processId: attempt.processId,
				processGroupId: attempt.processId,
				processStartedAt: attempt.processStartedAt,
				startedAt: now,
				status: 'running',
			})
			.run();
		if (options.file === false) return { id };
		const directory = temporaryAttemptDirectory(t.dir, id, 1);
		mkdirSync(directory, { recursive: true });
		const tempFile = path.join(directory, `${videoId(n)}.mp4.part`);
		writeFileSync(tempFile, Buffer.alloc(64));
		return { id, tempFile };
	}

	function recording(id: string) {
		return t.db.select().from(recordings).where(eq(recordings.id, id)).get();
	}

	function attemptOf(id: string) {
		return t.db.select().from(recordingAttempts).where(eq(recordingAttempts.recordingId, id)).get();
	}

	function filesOf(id: string) {
		return t.db.select().from(recordingFiles).where(eq(recordingFiles.recordingId, id)).all();
	}

	it('残っている録画プロセスは開始時刻を照合してから止め、ファイルを partial/ へ移して interrupted にする', async () => {
		const job = insertActive(1);
		const pid = 50_001;
		const { inspector, set } = fakeInspector({
			[pid]: { state: 'running', startedAt: PROCESS_STARTED_AT },
		});
		const signals: { pgid: number; signal: string }[] = [];
		// SIGINT を受けたら終了する
		await createWorker({
			inspector,
			signals,
			onSignal: () => set(pid, { state: 'not_found' }),
		}).recover();

		expect(signals).toEqual([{ pgid: pid, signal: 'SIGINT' }]);
		expect(recording(job.id)).toMatchObject({
			status: 'interrupted',
			stopReason: 'host_shutdown',
			errorCode: 'INTERRUPTED_BY_RESTART',
			finishedAt: expect.any(Date),
		});
		expect(attemptOf(job.id)).toMatchObject({ status: 'interrupted' });
		// 部分ファイルは削除せず、partial/ に移して記録する
		const files = filesOf(job.id);
		expect(files).toHaveLength(1);
		expect(files[0]?.filePath.startsWith(path.join(t.dir, 'partial'))).toBe(true);
		expect(existsSync(files[0]?.filePath ?? '')).toBe(true);
		const recovered = t.db
			.select()
			.from(events)
			.where(eq(events.recordingId, job.id))
			.all()
			.filter((e) => e.eventType === 'recording.recovered');
		expect(recovered).toHaveLength(1);
	});

	it('SIGINT で止まらなければ、猶予時間の後に SIGKILL を送る', async () => {
		insertActive(1);
		const pid = 50_001;
		const { inspector, set } = fakeInspector({
			[pid]: { state: 'running', startedAt: PROCESS_STARTED_AT },
		});
		const signals: { pgid: number; signal: string }[] = [];
		await createWorker({
			inspector,
			signals,
			gracefulStopTimeoutMs: 100,
			onSignal: (_pgid, signal) => {
				if (signal === 'SIGKILL') set(pid, { state: 'not_found' });
			},
		}).recover();
		expect(signals.map((s) => s.signal)).toEqual(['SIGINT', 'SIGKILL']);
	});

	it('リーダーが終わっても同じグループのプロセスが残っていれば、グループが終わるまでファイルを動かさない', async () => {
		const job = insertActive(1);
		const pid = 50_001;
		let groupAlive = true;
		const { inspector, set } = fakeInspector({
			[pid]: { state: 'running', startedAt: PROCESS_STARTED_AT },
		});
		const signals: { pgid: number; signal: string }[] = [];
		await createWorker({
			inspector,
			signals,
			gracefulStopTimeoutMs: 100,
			groupAlive: () => groupAlive,
			onSignal: (_pgid, signal) => {
				// SIGINT でリーダー（yt-dlp）だけが終わり、ffmpeg は SIGKILL まで残る
				set(pid, { state: 'not_found' });
				if (signal === 'SIGKILL') groupAlive = false;
			},
		}).recover();
		expect(signals.map((s) => s.signal)).toEqual(['SIGINT', 'SIGKILL']);
		expect(recording(job.id)).toMatchObject({
			status: 'interrupted',
			errorCode: 'INTERRUPTED_BY_RESTART',
		});
		expect(filesOf(job.id)).toHaveLength(1);
	});

	it('止まったことを確かめられなければ、ファイルを動かさず、再実行も受け付けない', async () => {
		const job = insertActive(1);
		const pid = 50_001;
		const { inspector } = fakeInspector({
			[pid]: { state: 'running', startedAt: PROCESS_STARTED_AT },
		});
		// シグナルを無視し続ける
		await createWorker({ inspector, signals: [], gracefulStopTimeoutMs: 50 }).recover();
		expect(recording(job.id)).toMatchObject({
			status: 'interrupted',
			errorCode: 'ORPHAN_UNVERIFIED',
		});
		expect(existsSync(job.tempFile ?? '')).toBe(true);
		expect(filesOf(job.id)).toHaveLength(0);
		const app = createApp({ db: t.db, logger });
		const res = await app.request(`/api/v1/recordings/${job.id}/retry`, {
			method: 'POST',
			headers: authenticatedHeaders(t.db),
		});
		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: { details: unknown } }).error.details).toEqual({
			reason: 'orphan_unverified',
		});
	});

	it('shutdown は実行中の復旧が終わるのを待つ', async () => {
		const job = insertActive(1);
		const pid = 50_001;
		const { inspector, set } = fakeInspector({
			[pid]: { state: 'running', startedAt: PROCESS_STARTED_AT },
		});
		const current = createWorker({
			inspector,
			signals: [],
			gracefulStopTimeoutMs: 1_000,
			onSignal: () => setTimeout(() => set(pid, { state: 'not_found' }), 200),
		});
		current.start();
		await current.shutdown();
		worker = undefined;
		expect(recording(job.id)?.status).toBe('interrupted');
		expect(attemptOf(job.id)?.finishedAt).toEqual(expect.any(Date));
	});

	it('PID が別のプロセスに再利用されていれば、シグナルを送らずに interrupted にする', async () => {
		const job = insertActive(1);
		const { inspector } = fakeInspector({
			50001: { state: 'running', startedAt: new Date('2026-12-05T12:00:00Z') },
		});
		const signals: { pgid: number; signal: string }[] = [];
		await createWorker({ inspector, signals }).recover();
		expect(signals).toEqual([]);
		expect(recording(job.id)?.status).toBe('interrupted');
		expect(filesOf(job.id)).toHaveLength(1);
		expect(log.lines().some((line) => line.errorCode === 'PROCESS_MISMATCH')).toBe(true);
	});

	it('開始時刻を記録できていなければ、PID が動いていてもシグナルを送らず、ファイルを動かさない', async () => {
		const job = insertActive(1, { attempt: { processId: 50_001, processStartedAt: null } });
		const { inspector } = fakeInspector({
			50001: { state: 'running', startedAt: PROCESS_STARTED_AT },
		});
		const signals: { pgid: number; signal: string }[] = [];
		await createWorker({ inspector, signals }).recover();
		expect(signals).toEqual([]);
		expect(recording(job.id)).toMatchObject({
			status: 'interrupted',
			errorCode: 'ORPHAN_UNVERIFIED',
		});
		// 書き込み中かもしれないため、一時ディレクトリに残す（削除もしない）
		expect(filesOf(job.id)).toHaveLength(0);
		expect(existsSync(job.tempFile ?? '')).toBe(true);
	});

	it('ps が失敗したら、シグナルを送らずファイルも動かさない', async () => {
		const job = insertActive(1);
		const { inspector } = fakeInspector({ 50001: { state: 'error' } });
		const signals: { pgid: number; signal: string }[] = [];
		await createWorker({ inspector, signals }).recover();
		expect(signals).toEqual([]);
		expect(recording(job.id)?.status).toBe('interrupted');
		expect(existsSync(job.tempFile ?? '')).toBe(true);
	});

	it('プロセスを起動する前に落ちた starting のジョブや再試行待ちのジョブも interrupted にする', async () => {
		const starting = insertActive(1, { status: 'starting', attempt: null });
		const retrying = insertActive(2, { status: 'retrying' });
		t.db
			.update(recordingAttempts)
			.set({ status: 'failed', finishedAt: new Date() })
			.where(eq(recordingAttempts.recordingId, retrying.id))
			.run();
		const { inspector } = fakeInspector({});
		await createWorker({ inspector, signals: [] }).recover();
		expect(recording(starting.id)?.status).toBe('interrupted');
		expect(recording(retrying.id)?.status).toBe('interrupted');
		// 再試行待ちだったジョブの最後の試行のファイルも partial/ へ移す
		expect(filesOf(retrying.id)).toHaveLength(1);
		expect(attemptOf(retrying.id)?.status).toBe('failed');
	});

	it('start は復旧を済ませてから待機キューのジョブを起動し、中断したジョブを起動し直さない', async () => {
		const active = insertActive(1, { status: 'starting', attempt: null });
		const queuedId = randomUUID();
		const now = new Date();
		t.db
			.insert(recordings)
			.values({
				id: queuedId,
				videoId: videoId(2),
				sourceUrl: `https://www.youtube.com/watch?v=${videoId(2)}`,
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
		const { inspector } = fakeInspector({});
		createWorker({ inspector, signals: [] }).start();
		await waitFor(
			() => recording(queuedId)?.status,
			(s) => s === 'completed',
		);
		expect(recording(active.id)?.status).toBe('interrupted');
		expect(attemptOf(active.id)).toBeUndefined();
	});

	it('実際に残った録画プロセス（別プロセスグループ）を、ps の開始時刻で照合して止める', async () => {
		const child = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
		child.unref();
		const pid = child.pid ?? 0;
		const ps = createPsProcessInspector();
		const inspection = await ps.inspect(pid);
		if (inspection.state !== 'running') throw new Error('sleep を起動できませんでした');
		const job = insertActive(1, {
			attempt: { processId: pid, processStartedAt: inspection.startedAt },
			file: false,
		});
		try {
			await createWorker({ realSignals: true, inspector: ps }).recover();
			expect((await ps.inspect(pid)).state).toBe('not_found');
			expect(recording(job.id)?.status).toBe('interrupted');
		} finally {
			try {
				process.kill(-pid, 'SIGKILL');
			} catch {
				// 既に終了している
			}
		}
	});

	it('スケジューラーは起動時に、許容時間内の遅れた予約を実行し、過ぎた予約を missed にする', () => {
		const now = new Date();
		function insertSchedule(n: number, minutesAgo: number) {
			const id = randomUUID();
			t.db
				.insert(schedules)
				.values({
					id,
					videoId: videoId(n),
					sourceUrl: `https://www.youtube.com/watch?v=${videoId(n)}`,
					scheduledAt: new Date(now.getTime() - minutesAgo * 60_000),
					status: 'scheduled',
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
			return id;
		}
		const late = insertSchedule(1, 5);
		const tooLate = insertSchedule(2, 45);
		const scheduler = createScheduler({ db: t.db, logger, now: () => now });
		scheduler.start();
		scheduler.stop();
		const status = (id: string) =>
			t.db.select().from(schedules).where(eq(schedules.id, id)).get()?.status;
		expect(status(late)).toBe('dispatched');
		expect(status(tooLate)).toBe('missed');
		expect(
			t.db
				.select()
				.from(recordings)
				.all()
				.filter((r) => r.scheduleId === late),
		).toHaveLength(1);
	});

	it('部分ファイルの一時ディレクトリを削除しない', async () => {
		const job = insertActive(1);
		const { inspector } = fakeInspector({});
		await createWorker({ inspector, signals: [] }).recover();
		// ファイルは partial/ へ移り、移した後も元のディレクトリ自体は残してよい
		const partialFiles = readdirSync(path.join(t.dir, 'partial'), { recursive: true });
		expect(partialFiles.some((name) => String(name).endsWith('.mp4.part'))).toBe(true);
		expect(recording(job.id)?.status).toBe('interrupted');
	});
});

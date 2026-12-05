import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { asc, eq, sql } from 'drizzle-orm';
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
import { createSpawnRecordingEngine } from '../../../src/recording/engine';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, type MockScenario, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const VIDEO = 'dQw4w9WgXcQ';
/** 録画中に終了処理をした場合の確定状態（ファイルが残るため partial） */
const SHUTDOWN_STATUS = 'partial';

function isTerminal(status: string | undefined) {
	return ['completed', 'partial', 'failed', 'cancelled', 'interrupted', 'missed'].includes(
		status ?? '',
	);
}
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
		retry: { maxAttempts: number; initialDelayMs?: number; maxDelayMs?: number } = {
			maxAttempts: 0,
		},
		extra: Partial<Parameters<typeof createRecordingWorker>[0]> = {},
	) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine(scenario, env),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			retryPolicy: { initialDelayMs: 10, maxDelayMs: 40, ...retry },
			...extra,
		});
		const app = createApp({ db: t.db, logger, onRecordingQueued: () => worker?.tick() });
		return app;
	}

	function post(app: ReturnType<typeof setup>, body: unknown) {
		return app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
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
			.orderBy(asc(events.createdAt), sql`rowid`)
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
			const res = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: authenticatedHeaders(t.db),
				body: 'not json',
			});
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
			// 完成ファイルは recordings/ に命名規則どおりの名前で置く（§8.2、§8.3）
			expect(path.dirname(files[0]?.filePath ?? '')).toBe(path.join(t.dir, 'recordings'));
			expect(path.basename(files[0]?.filePath ?? '')).toMatch(
				new RegExp(`^${VIDEO}_\\d{8}-\\d{6}\\.mp4$`),
			);
			expect(existsSync(files[0]?.filePath ?? '')).toBe(true);
			expect(recording(id)?.outputDirectory).toBe(path.join(t.dir, 'recordings'));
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
			// 部分ファイルは削除せず partial/ へ移す
			expect(path.dirname(files[0]?.filePath ?? '')).toBe(path.join(t.dir, 'partial'));
			expect(files[0]?.filePath.endsWith('.mp4.part')).toBe(true);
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
			// 再試行を使い切ったことを終了の記録に残す（通知で使う）
			const finished = t.db
				.select()
				.from(events)
				.where(eq(events.recordingId, id))
				.all()
				.find((e) => e.eventType === 'recording.finished');
			expect(JSON.parse(finished?.payload ?? '{}')).toMatchObject({
				status: 'failed',
				retryCount: 2,
				retryExhausted: true,
			});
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
			// 録画ファイルにデータが書き込まれてから止める
			await new Promise((resolve) => setTimeout(resolve, 100));
			await worker?.shutdown();
			const after = recording(id);
			expect(after?.stopReason).toBe('host_shutdown');
			expect(after?.status).toBe(SHUTDOWN_STATUS);
		});

		it('SIGINT で止まらないプロセスは猶予時間の後に SIGKILL で止める', async () => {
			const app = setup('ignore-sigint', {}, { maxAttempts: 0 }, { gracefulStopTimeoutMs: 200 });
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'recording',
			);
			const startedAt = Date.now();
			await worker?.shutdown();
			expect(Date.now() - startedAt).toBeLessThan(3_000);
			const [attempt] = t.db
				.select()
				.from(recordingAttempts)
				.where(eq(recordingAttempts.recordingId, id))
				.all();
			expect(attempt?.exitSignal).toBe('SIGKILL');
			expect(isTerminal(recording(id)?.status)).toBe(true);
		});

		it('再試行の待機中に終了したジョブは interrupted として確定する', async () => {
			const app = setup(
				'network-error',
				{},
				{ maxAttempts: 3, initialDelayMs: 5_000, maxDelayMs: 5_000 },
			);
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'retrying',
			);
			await worker?.shutdown();
			expect(recording(id)).toMatchObject({ status: 'interrupted', stopReason: 'host_shutdown' });
		});

		it('進捗行を出さずにファイルを書き終えた録画も完了として確定する', async () => {
			const app = setup('silent');
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'completed',
			);
			expect(statusHistory(id)).toEqual(['starting', 'recording', 'processing', 'completed']);
		});

		it('再試行の起動も同時実行数の上限を守る', async () => {
			const app = setup(
				'network-error',
				{},
				{ maxAttempts: 1, initialDelayMs: 300, maxDelayMs: 300 },
				{ maxConcurrent: 1 },
			);
			const first = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(first.id),
				(r) => r?.status === 'retrying',
			);
			// 再試行の待機中に別の動画を登録する
			const second = (await (
				await post(app, { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', waitForLive: false })
			).json()) as { id: string };
			let maxActive = 0;
			await waitFor(
				() => {
					const active = t.db
						.select()
						.from(recordings)
						.all()
						.filter((r) => ['starting', 'recording'].includes(r.status)).length;
					maxActive = Math.max(maxActive, active);
					return [recording(first.id)?.status, recording(second.id)?.status];
				},
				(statuses) => statuses.every((status) => isTerminal(status)),
			);
			expect(maxActive).toBeLessThanOrEqual(1);
		});

		it('実行ファイルを起動できない場合は再試行せず failed にする', async () => {
			worker = createRecordingWorker({
				db: t.db,
				engine: createSpawnRecordingEngine({ executablePath: path.join(t.dir, 'missing-yt-dlp') }),
				logger,
				storageRoot: t.dir,
				pollIntervalMs: 50,
				retryPolicy: { maxAttempts: 3, initialDelayMs: 10, maxDelayMs: 40 },
			});
			const app = createApp({ db: t.db, logger, onRecordingQueued: () => worker?.tick() });
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			const failed = await waitFor(
				() => recording(id),
				(r) => r?.status === 'failed',
			);
			expect(failed?.retryCount).toBe(0);
			const attempts = t.db
				.select()
				.from(recordingAttempts)
				.where(eq(recordingAttempts.recordingId, id))
				.all();
			expect(attempts).toHaveLength(1);
			expect(attempts[0]?.processId).toBeNull();
		});
	});

	describe('保存先への配置', () => {
		function filesOf(id: string) {
			return t.db.select().from(recordingFiles).where(eq(recordingFiles.recordingId, id)).all();
		}

		it('保存先のパスに _ や % を含んでいても、完成ファイルを recordings/ へ移す', async () => {
			const root = path.join(t.dir, 'my_drive%x');
			const app = setup('normal', {}, { maxAttempts: 0 }, { storageRoot: root });
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'completed',
			);
			const [file] = filesOf(id);
			expect(path.dirname(file?.filePath ?? '')).toBe(path.join(root, 'recordings'));
			expect(existsSync(file?.filePath ?? '')).toBe(true);
		});

		it('断片ファイルは元の名前のまま partial/<録画ID>/attempt-N/ に置く', async () => {
			const app = setup('fragments');
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'failed',
			);
			const names = filesOf(id)
				.map((f) => path.relative(path.join(t.dir, 'partial'), f.filePath))
				.sort();
			expect(names).toEqual([
				path.join(id, 'attempt-1', `${VIDEO}.f137.mp4.part-Frag1`),
				path.join(id, 'attempt-1', `${VIDEO}.f137.mp4.part-Frag2`),
			]);
			for (const file of filesOf(id)) expect(existsSync(file.filePath)).toBe(true);
		});

		it('再試行のあとに完了した場合、失敗した試行の動画は partial/ に置く', async () => {
			const app = setup('flaky', {}, { maxAttempts: 2 });
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'completed',
			);
			const directories = filesOf(id)
				.map((f) => path.basename(path.dirname(f.filePath)))
				.sort();
			expect(directories).toEqual(['partial', 'recordings']);
			expect(recording(id)?.outputDirectory).toBe(path.join(t.dir, 'recordings'));
		});

		it('再試行の待機中に終了した場合も、一時ファイルを partial/ へ移す', async () => {
			const app = setup(
				'network-error',
				{},
				{ maxAttempts: 3, initialDelayMs: 5_000, maxDelayMs: 5_000 },
			);
			const { id } = (await (await post(app, { url: URL_INPUT, waitForLive: false })).json()) as {
				id: string;
			};
			await waitFor(
				() => recording(id),
				(r) => r?.status === 'retrying',
			);
			await worker?.shutdown();
			const files = filesOf(id);
			expect(files.length).toBeGreaterThan(0);
			for (const file of files) {
				expect(path.dirname(file.filePath)).toBe(path.join(t.dir, 'partial'));
			}
		});
	});
});

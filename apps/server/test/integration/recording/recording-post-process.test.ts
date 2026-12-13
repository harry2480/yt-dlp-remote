import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { recordingAttempts, recordingFiles, recordings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import {
	createMockEngine,
	createMockPostProcessor,
	type MockScenario,
	waitFor,
} from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const VIDEO = 'dQw4w9WgXcQ';

describe('録画後の結合と FFprobe の検証（§7.7）', () => {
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

	async function record(
		scenario: MockScenario,
		postProcessorEnv: Record<string, string> = {},
		availableBytes?: number,
	) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine(scenario),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 },
			postProcessor: createMockPostProcessor(postProcessorEnv, availableBytes),
		});
		const app = createApp({ db: t.db, logger, onRecordingQueued: () => worker?.tick() });
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${VIDEO}`, waitForLive: false }),
		});
		const { id } = (await res.json()) as { id: string };
		const finished = await waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
			(r) => ['completed', 'partial', 'failed'].includes(r?.status ?? ''),
		);
		const files = t.db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.recordingId, id))
			.all();
		return { recording: finished, files };
	}

	it('完成した動画を FFprobe で検証し、コーデックと長さを記録する', async () => {
		const { recording, files } = await record('normal');
		expect(recording?.status).toBe('completed');
		const video = files.find((file) => file.fileType === 'video');
		expect(video).toMatchObject({
			verificationStatus: 'verified',
			videoCodec: 'h264',
			audioCodec: 'aac',
			durationSeconds: 12,
		});
		expect(video && existsSync(video.filePath)).toBe(true);
	});

	it('検証に失敗しても録画の状態は変えず、ファイルを残して検証結果だけを failed にする', async () => {
		const { recording, files } = await record('normal', { MOCK_FFPROBE_FAIL: '1' });
		expect(recording?.status).toBe('completed');
		const video = files.find((file) => file.fileType === 'video');
		expect(video?.verificationStatus).toBe('failed');
		expect(video && existsSync(video.filePath)).toBe(true);
	});

	it('結合されずに残った映像と音声を再エンコードせずに結合し、元のファイルを partial/ に残す', async () => {
		const { recording, files } = await record('unmerged');
		expect(recording?.status).toBe('completed');
		const video = files.find((file) => file.fileType === 'video');
		expect(video).toMatchObject({ verificationStatus: 'verified', containerFormat: 'mp4' });
		expect(video?.filePath.startsWith(path.join(t.dir, 'recordings'))).toBe(true);
		// 模擬 FFmpeg は入力をつなげて書く（映像 2048 バイト + 音声 1024 バイト）
		expect(video && readFileSync(video.filePath).length).toBe(3072);
		const sources = files.filter((file) => file.fileType === 'partial');
		expect(sources.map((file) => path.basename(file.filePath)).sort()).toEqual([
			`${VIDEO}.f137.mp4`,
			`${VIDEO}.f140.m4a`,
		]);
		for (const source of sources) {
			expect(source.filePath.startsWith(path.join(t.dir, 'partial'))).toBe(true);
			expect(existsSync(source.filePath)).toBe(true);
		}
	});

	it('結合に失敗したら元のファイルを残し、途中の出力を完成した動画として扱わない', async () => {
		const { recording, files } = await record('unmerged', { MOCK_FFMPEG_FAIL: '1' });
		expect(files.some((file) => file.fileType === 'video')).toBe(false);
		expect(recording?.status).not.toBe('completed');
		const names = files.map((file) => path.basename(file.filePath));
		expect(names).toEqual(expect.arrayContaining([`${VIDEO}.f137.mp4`, `${VIDEO}.f140.m4a`]));
		// 途中まで書かれた結合結果は .part の部分ファイルとして残る（保存時に録画用の名前へ付け替わる）
		expect(files).toHaveLength(3);
		expect(files.filter((file) => file.filePath.endsWith('.part'))).toHaveLength(1);
		for (const file of files) expect(existsSync(file.filePath)).toBe(true);
	});

	/** SIGINT を無視して部分ファイルを書き続ける録画を、停止 API で止める（SIGKILL で終わる） */
	async function recordAndStop(postProcessorEnv: Record<string, string> = {}) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine('unmerged-partial'),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			gracefulStopTimeoutMs: 200,
			retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 },
			postProcessor: createMockPostProcessor(postProcessorEnv),
		});
		const app = createApp({
			db: t.db,
			logger,
			onRecordingQueued: () => worker?.tick(),
			onRecordingStopRequested: (recordingId) => void worker?.requestStop(recordingId),
		});
		const headers = authenticatedHeaders(t.db);
		const created = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${VIDEO}`, waitForLive: false }),
		});
		const { id } = (await created.json()) as { id: string };
		await waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
			(r) => r?.status === 'recording',
		);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const stopped = await app.request(`/api/v1/recordings/${id}/stop`, {
			method: 'POST',
			headers,
		});
		expect(stopped.status).toBe(202);
		const finished = await waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
			(r) => ['completed', 'partial', 'failed'].includes(r?.status ?? ''),
		);
		const [attempt] = t.db
			.select()
			.from(recordingAttempts)
			.where(eq(recordingAttempts.recordingId, id))
			.all();
		expect(attempt?.exitSignal).toBe('SIGKILL');
		const files = t.db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.recordingId, id))
			.all();
		return { id, recording: finished, files };
	}

	it('SIGINT で止まらず SIGKILL で終わった録画の、映像と音声の部分ファイルを結合する（#143）', async () => {
		const { id, recording, files } = await recordAndStop();
		expect(recording).toMatchObject({ status: 'completed', stopReason: 'user_requested' });
		const video = files.find((file) => file.fileType === 'video');
		expect(video).toMatchObject({ verificationStatus: 'verified', containerFormat: 'mp4' });
		expect(video?.filePath.startsWith(path.join(t.dir, 'recordings'))).toBe(true);
		const sources = files.filter((file) => file.fileType === 'partial');
		expect(sources.map((file) => path.basename(file.filePath)).sort()).toEqual([
			`${VIDEO}.f140.mp4.part`,
			`${VIDEO}.f399.mp4.part`,
		]);
		// 結合結果は元の部分ファイルをつなげたもの（模擬 FFmpeg）。元のファイルは削除しない
		const sourceBytes = sources.reduce((sum, file) => sum + readFileSync(file.filePath).length, 0);
		expect(sourceBytes).toBeGreaterThan(0);
		expect(video && readFileSync(video.filePath).length).toBe(sourceBytes);
		for (const source of sources) {
			expect(source.filePath.startsWith(path.join(t.dir, 'partial'))).toBe(true);
		}
		// 再開用の .ytdl は録画結果として登録せず、削除もしない（temporary/ に残る。§7.6）
		expect(files.some((file) => file.filePath.endsWith('.ytdl'))).toBe(false);
		const attemptDirectory = path.join(t.dir, 'temporary', id, 'attempt-1');
		expect(readdirSync(attemptDirectory).sort()).toEqual([
			`${VIDEO}.f140.mp4.ytdl`,
			`${VIDEO}.f399.mp4.ytdl`,
		]);
	});

	it('部分ファイルの結合に失敗したら、元の部分ファイルを残し、完了にしない（#143）', async () => {
		const { recording, files } = await recordAndStop({ MOCK_FFMPEG_FAIL: '1' });
		expect(recording?.status).not.toBe('completed');
		expect(files.some((file) => file.fileType === 'video')).toBe(false);
		const names = files.map((file) => path.basename(file.filePath));
		expect(names).toEqual(
			expect.arrayContaining([`${VIDEO}.f140.mp4.part`, `${VIDEO}.f399.mp4.part`]),
		);
		for (const file of files) expect(existsSync(file.filePath)).toBe(true);
	});

	it('作業領域が足りなければ結合せず、元のファイルを残す', async () => {
		const { files } = await record('unmerged', {}, 100);
		expect(files.some((file) => file.fileType === 'video')).toBe(false);
		expect(files.filter((file) => file.fileType === 'partial')).toHaveLength(2);
		for (const file of files) expect(existsSync(file.filePath)).toBe(true);
	});

	/** 1 回目の試行が失敗し、2 回目の試行に入った録画（§10.4）。各試行の yt-dlp の引数も返す */
	async function recordWithRetry(
		scenario: MockScenario,
		stop: boolean,
		/** 配信が終わったかの確認が返す値。undefined なら確認しない */
		streamEnded?: boolean | null | Error,
	) {
		const argsHistory = path.join(t.dir, 'args-history.jsonl');
		const checkedVideoIds: string[] = [];
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine(scenario, { MOCK_YTDLP_ARGS_HISTORY: argsHistory }),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			gracefulStopTimeoutMs: 2_000,
			retryPolicy: { maxAttempts: 1, initialDelayMs: 10, maxDelayMs: 40 },
			postProcessor: createMockPostProcessor(),
			...(streamEnded === undefined
				? {}
				: {
						streamEndChecker: {
							async hasStreamEnded(videoId: string) {
								checkedVideoIds.push(videoId);
								if (streamEnded instanceof Error) throw streamEnded;
								return streamEnded;
							},
						},
					}),
		});
		const app = createApp({
			db: t.db,
			logger,
			onRecordingQueued: () => worker?.tick(),
			onRecordingStopRequested: (recordingId) => void worker?.requestStop(recordingId),
		});
		const headers = authenticatedHeaders(t.db);
		const created = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: JSON.stringify({
				url: `https://www.youtube.com/watch?v=${VIDEO}`,
				waitForLive: false,
				liveFromStart: true,
			}),
		});
		const { id } = (await created.json()) as { id: string };
		if (stop) {
			await waitFor(
				() =>
					t.db.select().from(recordingAttempts).where(eq(recordingAttempts.recordingId, id)).all(),
				(attempts) => attempts.some((attempt) => attempt.attemptNumber === 2),
			);
			await waitFor(
				() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
				(r) => r?.status === 'recording',
			);
			await new Promise((resolve) => setTimeout(resolve, 100));
			const stopped = await app.request(`/api/v1/recordings/${id}/stop`, {
				method: 'POST',
				headers,
			});
			expect(stopped.status).toBe(202);
		}
		const finished = await waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
			(r) => ['completed', 'partial', 'failed'].includes(r?.status ?? ''),
		);
		const files = t.db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.recordingId, id))
			.all();
		const attemptArgs = readFileSync(argsHistory, 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as string[]);
		const attempts = t.db
			.select()
			.from(recordingAttempts)
			.where(eq(recordingAttempts.recordingId, id))
			.all();
		return { recording: finished, files, attemptArgs, attempts, checkedVideoIds };
	}

	it('前の試行に検証済みの動画があれば、再試行を利用者が止めても failed にせず completed にする', async () => {
		const { recording, files } = await recordWithRetry('merged-then-error', true);
		expect(recording).toMatchObject({
			status: 'completed',
			stopReason: 'user_requested',
			errorCode: null,
		});
		// 1 回目の動画は partial/ に置いたまま動かさない。2 回目の映像の部分ファイルも消さない（§7.6）
		const earlier = files.find((file) => file.fileType === 'video');
		expect(earlier).toMatchObject({
			verificationStatus: 'verified',
			availabilityStatus: 'available',
		});
		expect(earlier?.filePath.startsWith(path.join(t.dir, 'partial'))).toBe(true);
		expect(files.some((file) => file.filePath.endsWith('.f303.webm.part'))).toBe(true);
	});

	it('前の試行に検証済みの動画があり、再試行がファイルを残さず失敗したら partial にする', async () => {
		const { recording } = await recordWithRetry('merged-then-crash', false);
		expect(recording).toMatchObject({ status: 'partial', stopReason: 'process_error' });
	});

	it('前の試行が結合済みの動画を残していれば、再試行は配信の最初から取り直さない', async () => {
		const { attemptArgs } = await recordWithRetry('merged-then-crash', false);
		expect(attemptArgs).toHaveLength(2);
		expect(attemptArgs[0]).toContain('--live-from-start');
		expect(attemptArgs[1]).not.toContain('--live-from-start');
	});

	it('前の試行が動画を残していなければ、再試行も配信の最初から取る', async () => {
		const { recording, attemptArgs } = await recordWithRetry('crash', false);
		expect(recording?.status).toBe('failed');
		expect(attemptArgs).toHaveLength(2);
		for (const args of attemptArgs) expect(args).toContain('--live-from-start');
	});

	it('動画を残して異常終了し、配信がすでに終わっていれば、再試行せず completed にする', async () => {
		const { recording, attemptArgs, attempts, checkedVideoIds } = await recordWithRetry(
			'merged-then-error',
			false,
			true,
		);
		expect(recording).toMatchObject({
			status: 'completed',
			stopReason: 'stream_ended',
			errorCode: null,
			errorMessage: null,
			retryCount: 0,
		});
		expect(checkedVideoIds).toEqual([VIDEO]);
		expect(attemptArgs).toHaveLength(1);
		expect(attempts).toHaveLength(1);
		expect(attempts[0]).toMatchObject({ status: 'succeeded', exitCode: 1, errorMessage: null });
	});

	it('配信がまだ続いていれば、従来どおり再試行する', async () => {
		const { recording, attemptArgs } = await recordWithRetry('merged-then-crash', false, false);
		expect(recording).toMatchObject({ status: 'partial', stopReason: 'process_error' });
		expect(attemptArgs).toHaveLength(2);
	});

	it.each([
		['確認の結果が分からない', null],
		['確認が例外で失敗した', new Error('mock: 確認に失敗しました')],
	])('配信が終わったかを確かめられなければ（%s）、従来どおり再試行する', async (_label, result) => {
		const { attemptArgs } = await recordWithRetry('merged-then-crash', false, result);
		expect(attemptArgs).toHaveLength(2);
	});

	it('動画を残さずに異常終了したときは、配信が終わったかを確かめない', async () => {
		const { recording, checkedVideoIds } = await recordWithRetry('crash', false, true);
		expect(recording?.status).toBe('failed');
		expect(checkedVideoIds).toEqual([]);
	});
});

describe('createMediaPostProcessor の結合', () => {
	let t: ReturnType<typeof createTempDatabase>;

	beforeEach(() => {
		t = createTempDatabase();
	});

	afterEach(() => t.dispose());

	it('結合済みのファイルがあれば何もしない', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		for (const name of [`${VIDEO}.mp4`, `${VIDEO}.f137.mp4`, `${VIDEO}.f140.m4a`]) {
			writeFileSync(path.join(directory, name), Buffer.alloc(10));
		}
		const result = await createMockPostProcessor().mergeLeftoverFormats(directory, VIDEO);
		expect(result.status).toBe('not_needed');
	});

	it('MP4 に入らない映像（VP9）は MKV に結合する', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		writeFileSync(path.join(directory, `${VIDEO}.f248.webm`), Buffer.alloc(10));
		writeFileSync(path.join(directory, `${VIDEO}.f140.m4a`), Buffer.alloc(10));
		const result = await createMockPostProcessor().mergeLeftoverFormats(directory, VIDEO);
		expect(result).toMatchObject({
			status: 'merged',
			outputPath: path.join(directory, `${VIDEO}.mkv`),
		});
	});

	it('映像と音声の部分ファイル（.part）を結合する', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		writeFileSync(path.join(directory, `${VIDEO}.f399.mp4.part`), Buffer.alloc(30));
		writeFileSync(path.join(directory, `${VIDEO}.f140.mp4.part`), Buffer.alloc(10));
		writeFileSync(path.join(directory, `${VIDEO}.f399.mp4.ytdl`), '{}');
		const result = await createMockPostProcessor().mergeLeftoverFormats(directory, VIDEO);
		expect(result).toMatchObject({
			status: 'merged',
			outputPath: path.join(directory, `${VIDEO}.mp4`),
		});
		expect(
			result.status === 'merged' && result.sourcePaths.map((p) => path.basename(p)).sort(),
		).toEqual([`${VIDEO}.f140.mp4.part`, `${VIDEO}.f399.mp4.part`]);
		expect(readFileSync(path.join(directory, `${VIDEO}.mp4`)).length).toBe(40);
		// 元の部分ファイルは残す
		expect(existsSync(path.join(directory, `${VIDEO}.f399.mp4.part`))).toBe(true);
		expect(existsSync(path.join(directory, `${VIDEO}.f140.mp4.part`))).toBe(true);
	});

	it('同じ形式に完成したファイルと部分ファイルがあれば、完成したファイルを使う', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		writeFileSync(path.join(directory, `${VIDEO}.f137.mp4`), Buffer.alloc(30));
		writeFileSync(path.join(directory, `${VIDEO}.f137.mp4.part`), Buffer.alloc(5));
		writeFileSync(path.join(directory, `${VIDEO}.f140.m4a.part`), Buffer.alloc(10));
		const result = await createMockPostProcessor().mergeLeftoverFormats(directory, VIDEO);
		expect(result.status).toBe('merged');
		expect(
			result.status === 'merged' && result.sourcePaths.map((p) => path.basename(p)).sort(),
		).toEqual([`${VIDEO}.f137.mp4`, `${VIDEO}.f140.m4a.part`]);
		expect(readFileSync(path.join(directory, `${VIDEO}.mp4`)).length).toBe(40);
	});

	it('接尾辞の付いた形式 ID（140-drc）の部分ファイルも結合する', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		writeFileSync(path.join(directory, `${VIDEO}.f399.mp4.part`), Buffer.alloc(30));
		writeFileSync(path.join(directory, `${VIDEO}.f140-drc.mp4.part`), Buffer.alloc(10));
		const result = await createMockPostProcessor().mergeLeftoverFormats(directory, VIDEO);
		expect(result).toMatchObject({
			status: 'merged',
			outputPath: path.join(directory, `${VIDEO}.mp4`),
		});
	});

	it('webm の音声（opus）と結合するときは MKV にする', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		writeFileSync(path.join(directory, `${VIDEO}.f248.webm.part`), Buffer.alloc(30));
		writeFileSync(path.join(directory, `${VIDEO}.f251.webm.part`), Buffer.alloc(10));
		const result = await createMockPostProcessor().mergeLeftoverFormats(directory, VIDEO);
		expect(result).toMatchObject({
			status: 'merged',
			outputPath: path.join(directory, `${VIDEO}.mkv`),
		});
	});

	it('断片ファイル（.part-FragN）は結合の対象にしない', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		writeFileSync(path.join(directory, `${VIDEO}.f137.mp4.part-Frag1`), Buffer.alloc(10));
		writeFileSync(path.join(directory, `${VIDEO}.f140.m4a.part-Frag1`), Buffer.alloc(10));
		const result = await createMockPostProcessor().mergeLeftoverFormats(directory, VIDEO);
		expect(result.status).toBe('not_needed');
	});

	it('映像と音声がそろわなければ結合しない', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		writeFileSync(path.join(directory, `${VIDEO}.f137.mp4`), Buffer.alloc(10));
		writeFileSync(path.join(directory, `${VIDEO}.f136.mp4`), Buffer.alloc(10));
		const result = await createMockPostProcessor().mergeLeftoverFormats(directory, VIDEO);
		expect(result.status).toBe('skipped');
		expect(existsSync(path.join(directory, `${VIDEO}.mp4`))).toBe(false);
	});

	it('中断されていれば子プロセスを起動せず、結合もしない（終了処理）', async () => {
		const directory = path.join(t.dir, 'attempt');
		mkdirSync(directory);
		writeFileSync(path.join(directory, `${VIDEO}.f137.mp4`), Buffer.alloc(10));
		writeFileSync(path.join(directory, `${VIDEO}.f140.m4a`), Buffer.alloc(10));
		const processor = createMockPostProcessor();
		const aborted = AbortSignal.abort();
		expect((await processor.probe(path.join(directory, `${VIDEO}.f137.mp4`), aborted)).ok).toBe(
			false,
		);
		const result = await processor.mergeLeftoverFormats(directory, VIDEO, aborted);
		expect(result.status).toBe('skipped');
		expect(existsSync(path.join(directory, `${VIDEO}.mp4`))).toBe(false);
	});
});

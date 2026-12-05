import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { recordingFiles, recordings } from '../../../src/database/schema';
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

	it('作業領域が足りなければ結合せず、元のファイルを残す', async () => {
		const { files } = await record('unmerged', {}, 100);
		expect(files.some((file) => file.fileType === 'video')).toBe(false);
		expect(files.filter((file) => file.fileType === 'partial')).toHaveLength(2);
		for (const file of files) expect(existsSync(file.filePath)).toBe(true);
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

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { VideoMetadata } from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { recordingFiles, recordings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const VIDEO = 'dQw4w9WgXcQ';
const FETCHED: VideoMetadata = {
	title: '朝の配信',
	channelName: 'テストチャンネル',
	thumbnailUrl: `https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`,
};

/** 偽のメタデータ取得。実 YouTube にはアクセスしない */
function fakeResolver(resolve: (videoId: string) => Promise<VideoMetadata | null>) {
	const calls: string[] = [];
	return {
		calls,
		resolver: {
			resolve(videoId: string) {
				calls.push(videoId);
				return resolve(videoId);
			},
		},
	};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('録画開始時のタイトルの取得とファイル名（§8.3）', () => {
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
		metadata: { resolve(videoId: string): Promise<VideoMetadata | null> },
		options: { metadataWaitMs?: number; existingTitle?: string } = {},
	) {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine('normal'),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 },
			metadata,
			metadataWaitMs: options.metadataWaitMs,
		});
		// 登録直後には取得させず、既存のタイトルを入れてから録画を始める
		const app = createApp({ db: t.db, logger });
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${VIDEO}`, waitForLive: false }),
		});
		const { id } = (await res.json()) as { id: string };
		if (options.existingTitle) {
			t.db
				.update(recordings)
				.set({ title: options.existingTitle })
				.where(eq(recordings.id, id))
				.run();
		}
		worker.tick();
		const finished = await waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
			(r) => ['completed', 'partial', 'failed'].includes(r?.status ?? ''),
		);
		const video = t.db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.recordingId, id))
			.all()
			.find((file) => file.fileType === 'video');
		return { id, recording: finished, video };
	}

	it('取得できたら、タイトル・チャンネル名・サムネイルを記録し、タイトル入りの名前で保存する', async () => {
		const { calls, resolver } = fakeResolver(async () => FETCHED);
		const { recording, video } = await record(resolver);
		expect(calls).toEqual([VIDEO]);
		expect(recording).toMatchObject({
			status: 'completed',
			title: FETCHED.title,
			channelName: FETCHED.channelName,
			thumbnailUrl: FETCHED.thumbnailUrl,
		});
		const name = path.basename(video?.filePath ?? '');
		expect(name).toMatch(new RegExp(`^朝の配信_${VIDEO}_\\d{8}-\\d{6}\\.mp4$`));
		expect(video?.filePath.startsWith(path.join(t.dir, 'recordings'))).toBe(true);
		expect(video && existsSync(video.filePath)).toBe(true);
	});

	it('取得できなければ、動画 ID と録画開始日時の名前で保存し、録画は完了する', async () => {
		const { resolver } = fakeResolver(async () => null);
		const { recording, video } = await record(resolver);
		expect(recording).toMatchObject({ status: 'completed', title: null, channelName: null });
		expect(path.basename(video?.filePath ?? '')).toMatch(
			new RegExp(`^${VIDEO}_\\d{8}-\\d{6}\\.mp4$`),
		);
	});

	it('取得で例外が起きても、録画の状態は変えずに動画 ID の名前で保存する', async () => {
		const { resolver } = fakeResolver(async () => {
			throw new Error('network down');
		});
		const { recording, video } = await record(resolver);
		expect(recording?.status).toBe('completed');
		expect(recording?.title).toBeNull();
		expect(path.basename(video?.filePath ?? '')).toMatch(new RegExp(`^${VIDEO}_`));
	});

	it('すでにタイトルがある録画は取得せず、上書きしない', async () => {
		const { calls, resolver } = fakeResolver(async () => FETCHED);
		const { recording, video } = await record(resolver, { existingTitle: '既存のタイトル' });
		expect(calls).toEqual([]);
		expect(recording).toMatchObject({ status: 'completed', title: '既存のタイトル' });
		expect(path.basename(video?.filePath ?? '')).toMatch(new RegExp(`^既存のタイトル_${VIDEO}_`));
	});

	it('取得が遅ければ待つのを打ち切って終了処理を完了し、後から届いたタイトルは DB にだけ記録する', async () => {
		const { resolver } = fakeResolver(async () => {
			await sleep(800);
			return FETCHED;
		});
		const startedAt = Date.now();
		const { id, recording, video } = await record(resolver, { metadataWaitMs: 100 });
		expect(recording?.status).toBe('completed');
		expect(Date.now() - startedAt).toBeLessThan(3_000);
		expect(path.basename(video?.filePath ?? '')).toMatch(new RegExp(`^${VIDEO}_`));
		// 保存済みのファイルの名前は変えない
		const later = await waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
			(r) => r?.title === FETCHED.title,
		);
		expect(later?.title).toBe(FETCHED.title);
		const file = t.db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.id, video?.id ?? ''))
			.get();
		expect(file?.filePath).toBe(video?.filePath);
	});

	it('取得が終わらなくても、終了処理の中断（サーバーの終了）で待つのをやめる', async () => {
		const { resolver } = fakeResolver(() => new Promise(() => {}));
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine('long'),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			gracefulStopTimeoutMs: 1_000,
			retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 },
			metadata: resolver,
			metadataWaitMs: 60_000,
		});
		const app = createApp({ db: t.db, logger, onRecordingQueued: () => worker?.tick() });
		const res = await app.request('/api/v1/recordings', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${VIDEO}`, waitForLive: false }),
		});
		const { id } = (await res.json()) as { id: string };
		await waitFor(
			() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
			(r) => r?.status === 'recording',
		);
		const startedAt = Date.now();
		await worker.shutdown();
		worker = undefined;
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		const finished = t.db.select().from(recordings).where(eq(recordings.id, id)).get();
		expect(finished?.status).not.toBe('recording');
		expect(finished?.title).toBeNull();
	});
});

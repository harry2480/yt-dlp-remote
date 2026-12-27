import { randomUUID } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
	RecordingDetailResponse,
	RecordingListResponse,
	RecordingLogsResponse,
	RecordingStatus,
} from '@app/shared';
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
import { unlinkVerifiedFile } from '../../../src/services/recording-history';
import { evaluateCapacity } from '../../../src/storage/capacity';
import { ensureStorageLayout } from '../../../src/storage/layout';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const GB = 1024 ** 3;

/** 動画 ID（11 文字）を番号から作る */
function videoId(n: number) {
	return `historyT${String(n).padStart(3, '0')}`;
}

describe('録画の一覧・再実行・削除 API', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let root: string;
	let worker: RecordingWorker | undefined;
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream });

	beforeEach(() => {
		t = createTempDatabase();
		root = path.join(t.dir, 'storage');
		ensureStorageLayout(root);
	});

	afterEach(async () => {
		await worker?.shutdown();
		worker = undefined;
		t.dispose();
	});

	function setup(options: { storageRoot?: string | null; freeBytes?: number } = {}) {
		const freeBytes = options.freeBytes;
		return createApp({
			db: t.db,
			logger,
			onRecordingQueued: () => worker?.tick(),
			storageRoot: options.storageRoot === null ? undefined : (options.storageRoot ?? root),
			storage:
				freeBytes === undefined
					? undefined
					: {
							current: () =>
								evaluateCapacity({ freeBytes, minimumFreeBytes: 10 * GB, workingBytes: 0 }),
						},
		});
	}

	function insertRecording(
		n: number,
		options: {
			status?: RecordingStatus;
			title?: string | null;
			createdAt?: Date;
			startedAt?: Date | null;
		} = {},
	): string {
		const id = randomUUID();
		const createdAt = options.createdAt ?? new Date();
		t.db
			.insert(recordings)
			.values({
				id,
				videoId: videoId(n),
				sourceUrl: `https://www.youtube.com/watch?v=${videoId(n)}`,
				title: options.title === undefined ? `配信 ${n}` : options.title,
				status: options.status ?? 'completed',
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endType: 'stream_end',
				notificationEnabled: false,
				requestedAt: createdAt,
				startedAt: options.startedAt === undefined ? createdAt : options.startedAt,
				finishedAt: options.status && options.status !== 'completed' ? null : createdAt,
				retryCount: 2,
				errorCode: options.status === 'failed' ? 'NETWORK_ERROR' : null,
				createdAt,
				updatedAt: createdAt,
			})
			.run();
		return id;
	}

	function insertAttempt(recordingId: string, attemptNumber: number): string {
		const id = randomUUID();
		t.db
			.insert(recordingAttempts)
			.values({ id, recordingId, attemptNumber, status: 'failed' })
			.run();
		return id;
	}

	/** ファイルを実際に作り、recording_files に登録する */
	function insertFile(
		recordingId: string,
		options: { directory?: string; name?: string; size?: number; filePath?: string } = {},
	): { id: string; filePath: string } {
		const id = randomUUID();
		const size = options.size ?? 10;
		const filePath =
			options.filePath ??
			path.join(root, options.directory ?? 'recordings', options.name ?? `${id}.mp4`);
		if (!options.filePath) {
			mkdirSync(path.dirname(filePath), { recursive: true });
			writeFileSync(filePath, Buffer.alloc(size));
		}
		const now = new Date();
		t.db
			.insert(recordingFiles)
			.values({
				id,
				recordingId,
				filePath,
				fileType: 'video',
				containerFormat: 'mp4',
				fileSize: size,
				verificationStatus: 'unverified',
				availabilityStatus: 'available',
				createdAt: now,
				updatedAt: now,
			})
			.run();
		return { id, filePath };
	}

	function recording(id: string) {
		return t.db.select().from(recordings).where(eq(recordings.id, id)).get();
	}

	async function get<T>(app: ReturnType<typeof setup>, url: string) {
		const res = await app.request(url, { headers: authenticatedHeaders(t.db) });
		return { status: res.status, body: (await res.json()) as T };
	}

	async function send(app: ReturnType<typeof setup>, method: string, url: string) {
		const res = await app.request(url, { method, headers: authenticatedHeaders(t.db) });
		const text = await res.text();
		return { status: res.status, body: text ? JSON.parse(text) : null };
	}

	describe('GET /recordings', () => {
		it('作成日時の新しい順に返し、limit・offset で区切り、total に総数を返す', async () => {
			const app = setup();
			const base = Date.parse('2026-12-01T00:00:00Z');
			const ids = [1, 2, 3, 4, 5].map((n) =>
				insertRecording(n, { createdAt: new Date(base + n * 60_000) }),
			);
			const first = await get<RecordingListResponse>(app, '/api/v1/recordings?limit=2');
			expect(first.status).toBe(200);
			expect(first.body.total).toBe(5);
			expect(first.body.items.map((r) => r.id)).toEqual([ids[4], ids[3]]);
			const next = await get<RecordingListResponse>(app, '/api/v1/recordings?limit=2&offset=2');
			expect(next.body.items.map((r) => r.id)).toEqual([ids[2], ids[1]]);
		});

		it('状態（カンマ区切りで複数）・動画 ID・タイトルで絞り込む', async () => {
			const app = setup();
			const failed = insertRecording(1, { status: 'failed', title: '朝の配信' });
			const interrupted = insertRecording(2, { status: 'interrupted', title: '夜の配信' });
			insertRecording(3, { status: 'completed', title: '昼の配信 100%' });

			const byStatus = await get<RecordingListResponse>(
				app,
				'/api/v1/recordings?status=failed,interrupted',
			);
			expect(byStatus.body.items.map((r) => r.id).sort()).toEqual([failed, interrupted].sort());
			expect(byStatus.body.total).toBe(2);

			const byVideo = await get<RecordingListResponse>(
				app,
				`/api/v1/recordings?videoId=${videoId(2)}`,
			);
			expect(byVideo.body.items.map((r) => r.id)).toEqual([interrupted]);

			// 予約から作られた録画だけを返す
			const scheduleId = randomUUID();
			const at = new Date();
			t.db
				.insert(schedules)
				.values({
					id: scheduleId,
					videoId: videoId(2),
					sourceUrl: `https://www.youtube.com/watch?v=${videoId(2)}`,
					scheduledAt: at,
					triggerType: 'time',
					endType: 'stream_end',
					waitForLive: true,
					liveFromStart: true,
					quality: '1080p',
					notificationEnabled: false,
					status: 'dispatched',
					createdAt: at,
					updatedAt: at,
				})
				.run();
			t.db.update(recordings).set({ scheduleId }).where(eq(recordings.id, interrupted)).run();
			const bySchedule = await get<RecordingListResponse>(
				app,
				`/api/v1/recordings?scheduleId=${scheduleId}`,
			);
			expect(bySchedule.body.items.map((r) => r.id)).toEqual([interrupted]);

			const byTitle = await get<RecordingListResponse>(
				app,
				`/api/v1/recordings?title=${encodeURIComponent('朝')}`,
			);
			expect(byTitle.body.items.map((r) => r.id)).toEqual([failed]);

			t.db
				.update(recordings)
				.set({ channelName: '朝のチャンネル' })
				.where(eq(recordings.id, interrupted))
				.run();
			const byChannel = await get<RecordingListResponse>(
				app,
				`/api/v1/recordings?channel=${encodeURIComponent('朝の')}`,
			);
			expect(byChannel.body.items.map((r) => r.id)).toEqual([interrupted]);

			// % は文字として扱う（すべてに一致させない）
			const literal = await get<RecordingListResponse>(
				app,
				`/api/v1/recordings?title=${encodeURIComponent('%')}`,
			);
			expect(literal.body.items).toHaveLength(1);
			expect(literal.body.items[0]?.title).toBe('昼の配信 100%');
		});

		it('ファイルの合計サイズで並び替え、削除済みのファイルは数えない', async () => {
			const app = setup();
			const small = insertRecording(1);
			const large = insertRecording(2);
			const shrunk = insertRecording(3);
			insertFile(small, { size: 10 });
			insertFile(large, { size: 300 });
			const removed = insertFile(shrunk, { size: 1_000 });
			insertFile(shrunk, { size: 20 });
			t.db
				.update(recordingFiles)
				.set({ availabilityStatus: 'deleted' })
				.where(eq(recordingFiles.id, removed.id))
				.run();

			const res = await get<RecordingListResponse>(app, '/api/v1/recordings?sort=size&order=desc');
			expect(res.body.items.map((r) => [r.id, r.totalFileSize])).toEqual([
				[large, 300],
				[shrunk, 20],
				[small, 10],
			]);
		});

		it('開始日時で並び替えると、未開始の録画は末尾に置く', async () => {
			const app = setup();
			const base = Date.parse('2026-12-01T00:00:00Z');
			const notStarted = insertRecording(1, { status: 'failed', startedAt: null });
			const later = insertRecording(2, { startedAt: new Date(base + 60_000) });
			const earlier = insertRecording(3, { startedAt: new Date(base) });
			const asc = await get<RecordingListResponse>(
				app,
				'/api/v1/recordings?sort=startedAt&order=asc',
			);
			expect(asc.body.items.map((r) => r.id)).toEqual([earlier, later, notStarted]);
			const desc = await get<RecordingListResponse>(
				app,
				'/api/v1/recordings?sort=startedAt&order=desc',
			);
			expect(desc.body.items.map((r) => r.id)).toEqual([later, earlier, notStarted]);
		});

		it('検索条件が正しくなければ 400 を返す', async () => {
			const app = setup();
			for (const query of ['status=unknown', 'videoId=bad', 'sort=title', 'limit=0', 'limit=501']) {
				const res = await send(app, 'GET', `/api/v1/recordings?${query}`);
				expect(res.status, query).toBe(400);
				expect(res.body.error.code).toBe('VALIDATION_ERROR');
			}
		});
	});

	describe('GET /recordings/:id', () => {
		it('ファイルの一覧を含め、サーバー上の絶対パスは返さない', async () => {
			const app = setup();
			const id = insertRecording(1);
			const file = insertFile(id, { directory: 'partial', name: 'live.mp4', size: 42 });
			const res = await get<RecordingDetailResponse>(app, `/api/v1/recordings/${id}`);
			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({
				id,
				videoId: videoId(1),
				status: 'completed',
				endCondition: { type: 'stream_end' },
				totalFileSize: 42,
				files: [{ id: file.id, fileName: 'live.mp4', directory: 'partial', fileSize: 42 }],
			});
			expect(JSON.stringify(res.body)).not.toContain(root);
		});

		it('アプリの外で消されたファイルは missing と表示し、戻れば available に戻す', async () => {
			const app = setup();
			const id = insertRecording(1);
			const file = insertFile(id, { name: 'moved.mp4' });
			renameSync(file.filePath, `${file.filePath}.bak`);
			const missing = await get<RecordingDetailResponse>(app, `/api/v1/recordings/${id}`);
			expect(missing.body.files[0]?.availabilityStatus).toBe('missing');
			// 履歴は消さない
			expect(t.db.select().from(recordings).where(eq(recordings.id, id)).get()).toBeDefined();

			renameSync(`${file.filePath}.bak`, file.filePath);
			const back = await get<RecordingDetailResponse>(app, `/api/v1/recordings/${id}`);
			expect(back.body.files[0]?.availabilityStatus).toBe('available');
		});

		it('保存先が見えない（未マウントなど）間は missing にしない', async () => {
			const app = setup({ storageRoot: path.join(root, 'unmounted') });
			const id = insertRecording(1);
			const file = insertFile(id, { name: 'away.mp4' });
			renameSync(file.filePath, `${file.filePath}.bak`);
			const res = await get<RecordingDetailResponse>(app, `/api/v1/recordings/${id}`);
			expect(res.body.files[0]?.availabilityStatus).toBe('available');
		});

		it('録画中の録画のファイルは確かめない', async () => {
			const app = setup();
			const id = insertRecording(1, { status: 'recording' });
			const file = insertFile(id, { name: 'live.part' });
			renameSync(file.filePath, `${file.filePath}.tmp`);
			const res = await get<RecordingDetailResponse>(app, `/api/v1/recordings/${id}`);
			expect(res.body.files[0]?.availabilityStatus).toBe('available');
		});

		it('存在しない録画には 404 を返す', async () => {
			const res = await send(setup(), 'GET', `/api/v1/recordings/${randomUUID()}`);
			expect(res.status).toBe(404);
			expect(res.body.error.code).toBe('RECORDING_NOT_FOUND');
		});
	});

	describe('POST /recordings/:id/retry', () => {
		it('失敗した録画を待機キューへ戻し、リトライ回数とエラーを消す', async () => {
			const app = setup();
			const id = insertRecording(1, {
				status: 'failed',
				createdAt: new Date(Date.now() - 3_600_000),
			});
			const before = recording(id);
			const res = await send(app, 'POST', `/api/v1/recordings/${id}/retry`);
			expect(res.status).toBe(202);
			expect(res.body).toEqual({ id, status: 'queued' });
			const after = recording(id);
			expect(after).toMatchObject({
				status: 'queued',
				retryCount: 0,
				errorCode: null,
				startedAt: null,
				finishedAt: null,
			});
			// 待機期限は再実行の時刻から数える
			expect(after?.requestedAt.getTime()).toBeGreaterThan(before?.requestedAt.getTime() ?? 0);
			const retryEvents = t.db
				.select()
				.from(events)
				.where(eq(events.recordingId, id))
				.all()
				.filter((e) => e.eventType === 'recording.retry_requested');
			expect(retryEvents).toHaveLength(1);
		});

		it('中断した録画も再実行でき、録画ワーカーは前回の続きの試行番号で録画する', async () => {
			const app = setup();
			worker = createRecordingWorker({
				db: t.db,
				engine: createMockEngine('normal'),
				logger,
				storageRoot: root,
				pollIntervalMs: 50,
				retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 10 },
			});
			const id = insertRecording(1, { status: 'interrupted' });
			insertAttempt(id, 1);
			insertAttempt(id, 2);
			const res = await send(app, 'POST', `/api/v1/recordings/${id}/retry`);
			expect(res.status).toBe(202);
			await waitFor(
				() => recording(id)?.status,
				(s) => s === 'completed',
			);
			const attempts = t.db
				.select()
				.from(recordingAttempts)
				.where(eq(recordingAttempts.recordingId, id))
				.all()
				.map((a) => a.attemptNumber)
				.sort();
			expect(attempts).toEqual([1, 2, 3]);
		});

		it('失敗・中断以外の録画には 409 を返す', async () => {
			const app = setup();
			const statuses = ['completed', 'partial', 'cancelled', 'missed', 'recording'] as const;
			for (const [i, status] of statuses.entries()) {
				const id = insertRecording(10 + i, { status });
				const res = await send(app, 'POST', `/api/v1/recordings/${id}/retry`);
				expect(res.status, status).toBe(409);
				expect(res.body.error).toMatchObject({
					code: 'RECORDING_NOT_RETRYABLE',
					details: { status },
				});
			}
		});

		it('同じ動画の未終了の録画があれば 409 を返し、状態を変えない', async () => {
			const app = setup();
			const failed = insertRecording(1, { status: 'failed' });
			insertRecording(1, { status: 'recording' });
			const res = await send(app, 'POST', `/api/v1/recordings/${failed}/retry`);
			expect(res.status).toBe(409);
			expect(res.body.error.code).toBe('RECORDING_CONFLICT');
			expect(recording(failed)?.status).toBe('failed');
		});

		it('終了時刻を過ぎた録画は再実行を受け付けない', async () => {
			const app = setup();
			const id = insertRecording(1, { status: 'failed' });
			t.db
				.update(recordings)
				.set({ endType: 'end_at', endAt: new Date(Date.now() - 1_000) })
				.where(eq(recordings.id, id))
				.run();
			const res = await send(app, 'POST', `/api/v1/recordings/${id}/retry`);
			expect(res.status).toBe(409);
			expect(res.body.error).toMatchObject({
				code: 'RECORDING_NOT_RETRYABLE',
				details: { reason: 'end_passed' },
			});
			expect(recording(id)?.status).toBe('failed');
		});

		it('空き容量が不足していれば 507 を返し、状態を変えない', async () => {
			const app = setup({ freeBytes: 1 * GB });
			const id = insertRecording(1, { status: 'failed' });
			const res = await send(app, 'POST', `/api/v1/recordings/${id}/retry`);
			expect(res.status).toBe(507);
			expect(recording(id)?.status).toBe('failed');
		});

		it('存在しない録画には 404 を返す', async () => {
			const res = await send(setup(), 'POST', `/api/v1/recordings/${randomUUID()}/retry`);
			expect(res.status).toBe(404);
		});
	});

	describe('DELETE /recordings/:id（履歴の削除）', () => {
		it('ファイルが残っている録画は 409 を返し、履歴もファイルも消さない', async () => {
			const app = setup();
			const id = insertRecording(1);
			const file = insertFile(id);
			const res = await send(app, 'DELETE', `/api/v1/recordings/${id}`);
			expect(res.status).toBe(409);
			expect(res.body.error).toMatchObject({
				code: 'RECORDING_HAS_FILES',
				details: { fileIds: [file.id] },
			});
			expect(recording(id)).toBeDefined();
			expect(existsSync(file.filePath)).toBe(true);
		});

		it('ファイルを削除した後は履歴を削除でき、イベントは録画との関連を外して残す', async () => {
			const app = setup();
			const id = insertRecording(1);
			insertAttempt(id, 1);
			const file = insertFile(id);
			expect((await send(app, 'DELETE', `/api/v1/recordings/${id}/files/${file.id}`)).status).toBe(
				200,
			);
			const res = await send(app, 'DELETE', `/api/v1/recordings/${id}`);
			expect(res.status).toBe(204);
			expect(recording(id)).toBeUndefined();
			expect(
				t.db.select().from(recordingAttempts).where(eq(recordingAttempts.recordingId, id)).all(),
			).toHaveLength(0);
			const deleted = t.db
				.select()
				.from(events)
				.all()
				.filter((e) => e.eventType === 'recording.history_deleted');
			expect(deleted).toHaveLength(1);
			expect(JSON.parse(deleted[0]?.payload ?? '{}')).toMatchObject({ recordingId: id });
			expect((await send(app, 'DELETE', `/api/v1/recordings/${id}`)).status).toBe(404);
		});

		it('終了していない録画の履歴は削除できない', async () => {
			const app = setup();
			const id = insertRecording(1, { status: 'queued' });
			const res = await send(app, 'DELETE', `/api/v1/recordings/${id}`);
			expect(res.status).toBe(409);
			expect(res.body.error.code).toBe('RECORDING_ACTIVE');
			expect(recording(id)).toBeDefined();
		});
	});

	describe('DELETE /recordings/:id/files/:fileId', () => {
		it('完成ファイルを削除し、行は deleted として残す。再送しても同じ結果を返す', async () => {
			const app = setup();
			const id = insertRecording(1);
			const file = insertFile(id);
			const res = await send(app, 'DELETE', `/api/v1/recordings/${id}/files/${file.id}`);
			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({ id: file.id, availabilityStatus: 'deleted' });
			expect(existsSync(file.filePath)).toBe(false);
			const again = await send(app, 'DELETE', `/api/v1/recordings/${id}/files/${file.id}`);
			expect(again.status).toBe(200);
			expect(again.body).toMatchObject({ id: file.id, availabilityStatus: 'deleted' });
			const fileEvents = t.db
				.select()
				.from(events)
				.where(eq(events.recordingId, id))
				.all()
				.filter((e) => e.eventType === 'recording.file_deleted');
			expect(fileEvents).toHaveLength(1);
		});

		it('録画中の録画のファイルは削除しない', async () => {
			const app = setup();
			const id = insertRecording(1, { status: 'recording' });
			const file = insertFile(id, { directory: 'partial' });
			const res = await send(app, 'DELETE', `/api/v1/recordings/${id}/files/${file.id}`);
			expect(res.status).toBe(409);
			expect(res.body.error.code).toBe('RECORDING_ACTIVE');
			expect(existsSync(file.filePath)).toBe(true);
		});

		it('一時ディレクトリ・保存先の外・シンボリックリンクのファイルは削除しない', async () => {
			const app = setup();
			const id = insertRecording(1, { status: 'failed' });
			const temporary = insertFile(id, { directory: path.join('temporary', id, 'attempt-1') });

			const outside = path.join(t.dir, 'outside.mp4');
			writeFileSync(outside, 'x');
			const outsideFile = insertFile(id, { filePath: outside });

			const target = path.join(t.dir, 'target.mp4');
			writeFileSync(target, 'x');
			const link = path.join(root, 'recordings', 'link.mp4');
			symlinkSync(target, link);
			const linkFile = insertFile(id, { filePath: link });

			// 正規化していない `..` を含むパス（DB の値が壊れていた場合）
			const traversal = insertFile(id, { filePath: `${root}/recordings/../../outside.mp4` });

			for (const file of [temporary, outsideFile, linkFile, traversal]) {
				const res = await send(app, 'DELETE', `/api/v1/recordings/${id}/files/${file.id}`);
				expect(res.status, file.filePath).toBe(409);
				expect(res.body.error.code).toBe('FILE_NOT_DELETABLE');
			}
			expect(existsSync(temporary.filePath)).toBe(true);
			expect(existsSync(outside)).toBe(true);
			expect(existsSync(link)).toBe(true);
			expect(existsSync(target)).toBe(true);
		});

		it('別の録画のファイル ID や存在しないファイルには 404 を返す', async () => {
			const app = setup();
			const owner = insertRecording(1);
			const other = insertRecording(2);
			const file = insertFile(owner);
			const res = await send(app, 'DELETE', `/api/v1/recordings/${other}/files/${file.id}`);
			expect(res.status).toBe(404);
			expect(res.body.error.code).toBe('FILE_NOT_FOUND');
			expect(existsSync(file.filePath)).toBe(true);
			expect(
				(await send(app, 'DELETE', `/api/v1/recordings/${owner}/files/${randomUUID()}`)).status,
			).toBe(404);
		});

		it('ファイルが既に無い場合も deleted にする', async () => {
			const app = setup();
			const id = insertRecording(1);
			const file = insertFile(id, {
				filePath: path.join(root, 'recordings', 'gone.mp4'),
			});
			const res = await send(app, 'DELETE', `/api/v1/recordings/${id}/files/${file.id}`);
			expect(res.status).toBe(200);
			expect(res.body.availabilityStatus).toBe('deleted');
		});

		it('保存先のディレクトリが欠けていても、ほかの場所のファイルは削除できる', async () => {
			const app = setup();
			const id = insertRecording(1);
			const file = insertFile(id, { directory: 'partial' });
			const recordingsDir = path.join(root, 'recordings');
			rmSync(recordingsDir, { recursive: true });
			const res = await send(app, 'DELETE', `/api/v1/recordings/${id}/files/${file.id}`);
			expect(res.status).toBe(200);
			expect(existsSync(file.filePath)).toBe(false);
		});

		it('保存先が設定されていなければ 503 を返す', async () => {
			const app = setup({ storageRoot: null });
			const id = insertRecording(1);
			const file = insertFile(id);
			const res = await send(app, 'DELETE', `/api/v1/recordings/${id}/files/${file.id}`);
			expect(res.status).toBe(503);
			expect(existsSync(file.filePath)).toBe(true);
		});
	});

	describe('GET /recordings/:id/logs', () => {
		it('試行の結果とイベントを時系列で返す', async () => {
			const app = setup();
			const id = insertRecording(1, { status: 'failed' });
			insertAttempt(id, 2);
			insertAttempt(id, 1);
			const base = Date.parse('2026-12-01T00:00:00Z');
			for (const [i, type] of ['recording.requested', 'recording.finished'].entries()) {
				t.db
					.insert(events)
					.values({
						id: randomUUID(),
						recordingId: id,
						eventType: type,
						severity: 'info',
						payload: JSON.stringify({ n: i }),
						createdAt: new Date(base + i * 1_000),
					})
					.run();
			}
			const res = await get<RecordingLogsResponse>(app, `/api/v1/recordings/${id}/logs`);
			expect(res.status).toBe(200);
			expect(res.body.attempts.map((a) => a.attemptNumber)).toEqual([1, 2]);
			expect(res.body.events.map((e) => [e.eventType, e.payload])).toEqual([
				['recording.requested', { n: 0 }],
				['recording.finished', { n: 1 }],
			]);
		});

		it('存在しない録画には 404 を返す', async () => {
			const res = await send(setup(), 'GET', `/api/v1/recordings/${randomUUID()}/logs`);
			expect(res.status).toBe(404);
		});
	});
});

describe('録画ファイルの削除の直前の照合（unlinkVerifiedFile、§15.7）', () => {
	let base: string;
	let root: string;
	let directory: string;
	let target: string;

	beforeEach(() => {
		base = mkdtempSync(path.join(tmpdir(), 'livekeeper-unlink-'));
		root = path.join(base, 'root');
		ensureStorageLayout(root);
		directory = path.join(root, 'recordings', 'rec-1');
		mkdirSync(directory);
		target = path.join(directory, 'video.mp4');
		writeFileSync(target, 'original');
	});

	afterEach(() => {
		rmSync(base, { recursive: true, force: true });
	});

	it('検証時と同じファイルなら削除する', () => {
		expect(unlinkVerifiedFile(root, target, lstatSync(target))).toBe('deleted');
		expect(existsSync(target)).toBe(false);
	});

	it('検証の後に途中のディレクトリを保存先の外へのシンボリックリンクに差し替えられたら、削除しない', () => {
		const verified = lstatSync(target);
		const outside = path.join(base, 'outside');
		mkdirSync(outside);
		writeFileSync(path.join(outside, 'video.mp4'), 'outside');
		renameSync(directory, path.join(root, 'recordings', 'moved'));
		symlinkSync(outside, directory);

		expect(unlinkVerifiedFile(root, target, verified)).toBe('changed');
		expect(readFileSync(path.join(outside, 'video.mp4'), 'utf8')).toBe('outside');
	});

	it('検証の後に途中のディレクトリを保存先の中の別のディレクトリへのリンクに差し替えられたら（dev/ino が違えば）、削除しない', () => {
		const verified = lstatSync(target);
		const otherDirectory = path.join(root, 'partial', 'rec-2');
		mkdirSync(otherDirectory);
		writeFileSync(path.join(otherDirectory, 'video.mp4'), 'other');
		renameSync(directory, path.join(root, 'recordings', 'moved'));
		symlinkSync(otherDirectory, directory);

		expect(unlinkVerifiedFile(root, target, verified)).toBe('changed');
		expect(readFileSync(path.join(otherDirectory, 'video.mp4'), 'utf8')).toBe('other');
		expect(readFileSync(path.join(root, 'recordings', 'moved', 'video.mp4'), 'utf8')).toBe(
			'original',
		);
	});

	it('検証の後に同じパスのファイルを入れ替えられたら、削除しない', () => {
		const verified = lstatSync(target);
		const replacement = path.join(directory, 'replacement.mp4');
		writeFileSync(replacement, 'replacement');
		renameSync(replacement, target);

		expect(unlinkVerifiedFile(root, target, verified)).toBe('changed');
		expect(readFileSync(target, 'utf8')).toBe('replacement');
	});

	it('照合の時点で無くなっていれば missing', () => {
		const verified = lstatSync(target);
		rmSync(target);
		expect(unlinkVerifiedFile(root, target, verified)).toBe('missing');
	});
});

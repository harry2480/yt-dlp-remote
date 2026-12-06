import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
	RecordingDetailResponse,
	RecordingResponse,
	RecordingStatus,
	ServerEvent,
	SettingsResponse,
} from '@app/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { events, recordingFiles, recordings } from '../../../src/database/schema';
import { createEventBus } from '../../../src/events/event-bus';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import {
	createAutoDeleteScheduler,
	runAutoDelete,
} from '../../../src/services/auto-delete-service';
import { autoDeleteRecordingFile } from '../../../src/services/recording-history';
import { readSettings, updateSettings } from '../../../src/services/settings-service';
import { ensureStorageLayout } from '../../../src/storage/layout';
import { authenticatedHeaders } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

const DAY_MS = 24 * 60 * 60 * 1_000;
const NOW = new Date('2026-12-31T00:00:00Z');

/** 動画 ID（11 文字）を番号から作る */
function videoId(n: number) {
	return `autoDelT${String(n).padStart(3, '0')}`;
}

describe('録画ファイルの自動削除（§8.5）', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let root: string;
	let counter = 0;
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream });

	beforeEach(() => {
		t = createTempDatabase();
		root = path.join(t.dir, 'storage');
		ensureStorageLayout(root);
	});

	afterEach(() => {
		t.dispose();
	});

	function enable(patch: {
		auto_delete_recordings?: boolean;
		auto_delete_retention_days?: number;
	}) {
		const result = updateSettings(
			{ db: t.db },
			{ auto_delete_recordings: true, ...patch },
			readSettings({ db: t.db }),
		);
		expect(result.ok).toBe(true);
	}

	function insertRecording(
		options: {
			status?: RecordingStatus;
			finishedDaysAgo?: number | null;
			protected?: boolean;
		} = {},
	): string {
		const id = randomUUID();
		counter += 1;
		const finishedDaysAgo = options.finishedDaysAgo === undefined ? 31 : options.finishedDaysAgo;
		const finishedAt =
			finishedDaysAgo === null ? null : new Date(NOW.getTime() - finishedDaysAgo * DAY_MS);
		const createdAt = new Date(NOW.getTime() - 60 * DAY_MS);
		t.db
			.insert(recordings)
			.values({
				id,
				videoId: videoId(counter),
				sourceUrl: `https://www.youtube.com/watch?v=${videoId(counter)}`,
				title: `配信 ${counter}`,
				status: options.status ?? 'completed',
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endType: 'stream_end',
				notificationEnabled: false,
				requestedAt: createdAt,
				startedAt: createdAt,
				finishedAt,
				protected: options.protected ?? false,
				createdAt,
				updatedAt: createdAt,
			})
			.run();
		return id;
	}

	/** ファイルを実際に作り、recording_files に登録する */
	function insertFile(
		recordingId: string,
		options: {
			directory?: string;
			name?: string;
			fileType?: string;
			verificationStatus?: string;
			create?: boolean;
		} = {},
	): { id: string; filePath: string } {
		const id = randomUUID();
		const filePath = path.join(
			root,
			options.directory ?? 'recordings',
			options.name ?? `${id}.mp4`,
		);
		if (options.create !== false) {
			mkdirSync(path.dirname(filePath), { recursive: true });
			writeFileSync(filePath, Buffer.alloc(16));
		}
		t.db
			.insert(recordingFiles)
			.values({
				id,
				recordingId,
				filePath,
				fileType: options.fileType ?? 'video',
				containerFormat: 'mp4',
				fileSize: 16,
				verificationStatus: options.verificationStatus ?? 'verified',
				availabilityStatus: 'available',
				createdAt: NOW,
				updatedAt: NOW,
			})
			.run();
		return { id, filePath };
	}

	function fileRow(id: string) {
		return t.db.select().from(recordingFiles).where(eq(recordingFiles.id, id)).get();
	}

	function eventsOf(recordingId: string, eventType: string) {
		return t.db
			.select()
			.from(events)
			.where(and(eq(events.recordingId, recordingId), eq(events.eventType, eventType)))
			.all();
	}

	function run(options: { activeRecordingIds?: string[] } = {}) {
		return runAutoDelete({
			db: t.db,
			storageRoot: root,
			logger,
			now: () => NOW,
			activeRecordingIds: () => options.activeRecordingIds ?? [],
		});
	}

	it('既定（無効）では何も削除しない', () => {
		const id = insertRecording({ finishedDaysAgo: 365 });
		const file = insertFile(id);
		expect(readSettings({ db: t.db }).auto_delete_recordings).toBe(false);
		expect(run()).toEqual({ ran: false, reason: 'disabled' });
		expect(existsSync(file.filePath)).toBe(true);
		expect(fileRow(file.id)?.availabilityStatus).toBe('available');
	});

	it('保持日数を過ぎた完了録画の動画を削除し、deleted にして履歴とイベントを残す', () => {
		enable({});
		const id = insertRecording({ finishedDaysAgo: 31 });
		const video = insertFile(id);
		// 同じ録画の部分ファイル（partial/ と .part）は消さない
		const leftover = insertFile(id, { directory: 'partial', name: 'attempt-1.mp4' });
		const part = insertFile(id, { name: 'x.mp4.part', fileType: 'partial' });

		const result = run();
		expect(result).toEqual({
			ran: true,
			deleted: 1,
			missing: 0,
			skipped: 0,
			failed: 0,
			limited: false,
		});
		expect(existsSync(video.filePath)).toBe(false);
		expect(fileRow(video.id)?.availabilityStatus).toBe('deleted');
		expect(existsSync(leftover.filePath)).toBe(true);
		expect(fileRow(leftover.id)?.availabilityStatus).toBe('available');
		expect(existsSync(part.filePath)).toBe(true);
		// 録画の履歴は残す
		expect(t.db.select().from(recordings).where(eq(recordings.id, id)).get()?.status).toBe(
			'completed',
		);
		const recorded = eventsOf(id, 'recording.file_auto_deleted');
		expect(recorded).toHaveLength(1);
		expect(JSON.parse(recorded[0]?.payload ?? '{}')).toEqual({
			fileId: video.id,
			fileType: 'video',
			fileSize: 16,
			retentionDays: 30,
		});
		// 2 回目は何もしない
		expect(run()).toEqual({
			ran: true,
			deleted: 0,
			missing: 0,
			skipped: 0,
			failed: 0,
			limited: false,
		});
	});

	it('削除しない録画：保持期間内・部分録画・中断・録画中・後処理中・保護付き・検証失敗', () => {
		enable({});
		const kept = [
			insertRecording({ finishedDaysAgo: 29 }),
			insertRecording({ status: 'partial' }),
			insertRecording({ status: 'interrupted' }),
			insertRecording({ status: 'failed' }),
			insertRecording({ status: 'recording', finishedDaysAgo: null }),
			insertRecording({ status: 'processing', finishedDaysAgo: null }),
			insertRecording({ protected: true }),
		].map((id) => insertFile(id));
		const failedVerification = insertRecording();
		const ok = insertFile(failedVerification);
		insertFile(failedVerification, {
			directory: 'partial',
			name: 'broken.mp4',
			verificationStatus: 'failed',
		});
		kept.push(ok);

		expect(run()).toEqual({
			ran: true,
			deleted: 0,
			missing: 0,
			skipped: 0,
			failed: 0,
			limited: false,
		});
		for (const file of kept) {
			expect(existsSync(file.filePath)).toBe(true);
			expect(fileRow(file.id)?.availabilityStatus).toBe('available');
		}
	});

	it('保持日数の設定に従う', () => {
		enable({ auto_delete_retention_days: 7 });
		const id = insertRecording({ finishedDaysAgo: 8 });
		const file = insertFile(id);
		const recent = insertFile(insertRecording({ finishedDaysAgo: 6 }));
		expect(run()).toMatchObject({ ran: true, deleted: 1 });
		expect(existsSync(file.filePath)).toBe(false);
		expect(existsSync(recent.filePath)).toBe(true);
	});

	it('録画ワーカーが扱っている録画のファイルは削除しない', () => {
		enable({});
		const id = insertRecording();
		const file = insertFile(id);
		expect(run({ activeRecordingIds: [id] })).toMatchObject({ ran: true, deleted: 0 });
		expect(existsSync(file.filePath)).toBe(true);
	});

	it('アプリの外で消えていたファイルは deleted にせず missing にする', () => {
		enable({});
		const id = insertRecording();
		const file = insertFile(id, { create: false });
		expect(run()).toMatchObject({ ran: true, deleted: 0, missing: 1 });
		expect(fileRow(file.id)?.availabilityStatus).toBe('missing');
		expect(eventsOf(id, 'recording.file_auto_deleted')).toHaveLength(0);
	});

	it('シンボリックリンクと、recordings/ の外を指すファイルは削除しない（§15.7）', () => {
		enable({});
		const outside = path.join(t.dir, 'outside.mp4');
		writeFileSync(outside, 'keep');
		const id = insertRecording();
		const link = insertFile(id, { create: false, name: 'link.mp4' });
		symlinkSync(outside, link.filePath);
		const escaped = insertFile(insertRecording(), {
			create: false,
			name: path.join('..', '..', 'outside.mp4'),
		});

		const result = run();
		expect(result).toMatchObject({ ran: true, deleted: 0 });
		expect(readFileSync(outside, 'utf8')).toBe('keep');
		expect(fileRow(link.id)?.availabilityStatus).toBe('available');
		expect(fileRow(escaped.id)?.availabilityStatus).toBe('available');
	});

	it('recordings/ がシンボリックリンクで保存先の外を指していれば削除しない', () => {
		enable({});
		const id = insertRecording();
		const file = insertFile(id);
		const elsewhere = path.join(t.dir, 'elsewhere');
		mkdirSync(elsewhere);
		writeFileSync(path.join(elsewhere, path.basename(file.filePath)), 'keep');
		rmSync(path.join(root, 'recordings'), { recursive: true });
		symlinkSync(elsewhere, path.join(root, 'recordings'));

		expect(run()).toMatchObject({ ran: true, deleted: 0, skipped: 1 });
		expect(existsSync(path.join(elsewhere, path.basename(file.filePath)))).toBe(true);
		expect(fileRow(file.id)?.availabilityStatus).toBe('available');
	});

	it('保存先が見つからない（外付けが外れている）ときは何もしない', () => {
		enable({});
		const id = insertRecording();
		const file = insertFile(id);
		const result = runAutoDelete({
			db: t.db,
			storageRoot: path.join(t.dir, 'not-mounted'),
			logger,
			now: () => NOW,
		});
		expect(result).toEqual({ ran: false, reason: 'storage_unreachable' });
		expect(fileRow(file.id)?.availabilityStatus).toBe('available');
	});

	it('削除の直前に条件を確かめ直し、満たさなくなっていれば削除しない', () => {
		const id = insertRecording({ protected: true });
		const file = insertFile(id);
		const outcome = autoDeleteRecordingFile(
			{ db: t.db, storageRoot: root, now: () => NOW },
			{ recordingId: id, fileId: file.id },
			(current) => !current.protected,
			{ retentionDays: 30 },
		);
		expect(outcome).toBe('not_eligible');
		expect(existsSync(file.filePath)).toBe(true);
	});

	it('定期実行は起動時に実行し、止めた後は実行しない', () => {
		enable({});
		const file = insertFile(insertRecording());
		const scheduler = createAutoDeleteScheduler({
			db: t.db,
			storageRoot: root,
			logger,
			now: () => NOW,
			intervalMs: 60 * 60 * 1_000,
		});
		scheduler.start();
		scheduler.stop();
		expect(existsSync(file.filePath)).toBe(false);
	});

	it('1 回の実行で削除する件数に上限を設け、残りは次の実行に回す', () => {
		enable({});
		const files = [1, 2, 3].map(() => insertFile(insertRecording()));
		const options = {
			db: t.db,
			storageRoot: root,
			logger,
			now: () => NOW,
			maxDeletionsPerRun: 2,
		};
		expect(runAutoDelete(options)).toMatchObject({ ran: true, deleted: 2, limited: true });
		expect(files.filter((f) => existsSync(f.filePath))).toHaveLength(1);
		expect(runAutoDelete(options)).toMatchObject({ ran: true, deleted: 1, limited: false });
		expect(files.filter((f) => existsSync(f.filePath))).toHaveLength(0);
	});

	it('既定の上限は 50 件', () => {
		enable({});
		const id = insertRecording();
		for (let i = 0; i < 51; i += 1) insertFile(id);
		expect(run()).toMatchObject({ ran: true, deleted: 50, limited: true });
		expect(run()).toMatchObject({ ran: true, deleted: 1, limited: false });
	});

	it('削除できないファイルの警告（FILE_NOT_DELETABLE）は、定期実行の間で同じファイルにつき 1 回だけ出す', () => {
		enable({});
		const memory = createMemoryStream();
		const id = insertRecording();
		const file = insertFile(id, { create: false, name: 'link.mp4' });
		const outside = path.join(t.dir, 'outside.mp4');
		writeFileSync(outside, 'keep');
		symlinkSync(outside, file.filePath);
		const scheduler = createAutoDeleteScheduler({
			db: t.db,
			storageRoot: root,
			logger: createLogger({ destination: memory.stream }),
			now: () => NOW,
		});
		expect(scheduler.check()).toMatchObject({ ran: true, skipped: 1 });
		expect(scheduler.check()).toMatchObject({ ran: true, skipped: 1 });
		const warnings = memory
			.lines()
			.filter((line) => line.errorCode === 'FILE_NOT_DELETABLE' && line.fileId === file.id);
		expect(warnings).toHaveLength(1);
		expect(readFileSync(outside, 'utf8')).toBe('keep');
	});

	it('ファイルを削除した録画は、既存の recording.completed を SSE へ送る（画面が取り直す）', () => {
		enable({});
		const deleted = insertRecording();
		insertFile(deleted);
		const kept = insertRecording({ protected: true });
		insertFile(kept);
		const published: ServerEvent[] = [];
		runAutoDelete({
			db: t.db,
			storageRoot: root,
			logger,
			now: () => NOW,
			publish: (event) => published.push(event),
		});
		expect(published).toEqual([
			{ type: 'recording.completed', data: { recordingId: deleted, status: 'completed' } },
		]);
	});

	describe('保護の API（PATCH /recordings/:id）', () => {
		let published: ServerEvent[] = [];
		function setup() {
			const eventBus = createEventBus();
			published = [];
			eventBus.subscribe((event) => published.push(event));
			return createApp({ db: t.db, logger, storageRoot: root, eventBus });
		}

		it('保護を変えたら今の状態の recording.* を SSE へ送る。変わらなければ送らない', async () => {
			const app = setup();
			const id = insertRecording();
			await patch(app, id, { protected: true });
			expect(published).toEqual([
				{ type: 'recording.completed', data: { recordingId: id, status: 'completed' } },
			]);
			await patch(app, id, { protected: true });
			expect(published).toHaveLength(1);
		});

		async function patch(app: ReturnType<typeof setup>, id: string, body: unknown) {
			const res = await app.request(`/api/v1/recordings/${id}`, {
				method: 'PATCH',
				headers: { ...authenticatedHeaders(t.db), 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			});
			// 成功なら録画、失敗ならエラー応答
			return {
				status: res.status,
				body: (await res.json()) as RecordingResponse & { error: { code: string } },
			};
		}

		it('保護を付け外しし、変わったときだけイベントに記録する。保護した録画は自動削除しない', async () => {
			const app = setup();
			enable({});
			const id = insertRecording();
			const file = insertFile(id);

			const on = await patch(app, id, { protected: true });
			expect(on.status).toBe(200);
			expect(on.body.protected).toBe(true);
			// 再送しても変わらない
			expect((await patch(app, id, { protected: true })).body.protected).toBe(true);
			expect(eventsOf(id, 'recording.protected')).toHaveLength(1);

			const detail = await app.request(`/api/v1/recordings/${id}`, {
				headers: authenticatedHeaders(t.db),
			});
			expect(((await detail.json()) as RecordingDetailResponse).protected).toBe(true);

			expect(run()).toMatchObject({ ran: true, deleted: 0 });
			expect(existsSync(file.filePath)).toBe(true);

			const off = await patch(app, id, { protected: false });
			expect(off.body.protected).toBe(false);
			expect(eventsOf(id, 'recording.unprotected')).toHaveLength(1);
			expect(run()).toMatchObject({ ran: true, deleted: 1 });
			expect(existsSync(file.filePath)).toBe(false);
		});

		it('録画中の録画にも付けられる', async () => {
			const id = insertRecording({ status: 'recording', finishedDaysAgo: null });
			const res = await patch(setup(), id, { protected: true });
			expect(res.status).toBe(200);
			expect(res.body.protected).toBe(true);
		});

		it('保護以外の項目・不正な値は 400、無い録画は 404', async () => {
			const app = setup();
			const id = insertRecording();
			expect((await patch(app, id, { protected: 'yes' })).status).toBe(400);
			expect((await patch(app, id, { protected: true, title: 'x' })).status).toBe(400);
			expect((await patch(app, id, {})).status).toBe(400);
			const missing = await patch(app, randomUUID(), { protected: true });
			expect(missing.status).toBe(404);
			expect(missing.body.error.code).toBe('RECORDING_NOT_FOUND');
		});
	});

	describe('設定 API', () => {
		it('既定値は無効・30 日で、保持日数は 1〜3650 日', async () => {
			const app = createApp({ db: t.db, logger });
			const headers = { ...authenticatedHeaders(t.db), 'Content-Type': 'application/json' };
			const current = await app.request('/api/v1/settings', { headers });
			const body = (await current.json()) as SettingsResponse;
			expect(body.settings.auto_delete_recordings).toBe(false);
			expect(body.settings.auto_delete_retention_days).toBe(30);
			for (const [value, status] of [
				[0, 400],
				[3651, 400],
				[1.5, 400],
				[3650, 200],
				[1, 200],
			] as const) {
				const res = await app.request('/api/v1/settings', {
					method: 'PATCH',
					headers,
					body: JSON.stringify({ auto_delete_retention_days: value }),
				});
				expect(res.status, String(value)).toBe(status);
			}
		});
	});
});

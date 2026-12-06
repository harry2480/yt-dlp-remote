import { randomUUID } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type {
	RecordingDetailResponse,
	RecordingFileResponse,
	RecordingLogsResponse,
	RecordingResponse,
	RecordingStatus,
} from '@app/shared';
import { and, asc, count, desc, eq, inArray, ne, type SQL, sql } from 'drizzle-orm';
import { type AppDatabase, isActiveVideoConflict } from '../database/client';
import { events, recordingAttempts, recordingFiles, recordings } from '../database/schema';
import { ORPHAN_UNVERIFIED } from '../recording/recovery-policy';
import { canTransition, isTerminalStatus } from '../recording/status-transition';
import { assertWithinRoot, PathOutsideRootError } from '../storage/safe-path';
import { isBrowserPlayable } from './recording-file-access';
import { toEndCondition } from './schedule-service';

/**
 * 録画履歴の参照・再実行・削除（要件定義 FR-011、§11.3、§15.7）。
 * 履歴の削除と動画ファイルの削除は別の操作として扱う。
 */

type ServiceDeps = {
	db: AppDatabase;
	now?: () => Date;
	newId?: () => string;
};

type RecordingRow = typeof recordings.$inferSelect;
type FileRow = typeof recordingFiles.$inferSelect;

/** 削除済みのファイル（行は残し、availability_status で表す） */
const DELETED = 'deleted';

/** 利用者が削除できるファイルの置き場所。録画中の一時ファイル（temporary/）は対象外 */
const DELETABLE_DIRECTORIES = ['recordings', 'partial'] as const;

/** 再実行できる状態。状態遷移表（status-transition.ts）で queued へ戻せるもの */
const RETRYABLE_STATUSES = (['failed', 'interrupted'] as const).filter((status) =>
	canTransition(status, 'queued'),
);

/** 削除していないファイルの合計サイズ（並び替えと応答に使う） */
// drizzle は単一テーブルの select で列名からテーブル名を省くため、相関サブクエリでは列を明示的に修飾する
const totalFileSize = sql<number>`(
	select coalesce(sum("rf"."file_size"), 0)
	from ${recordingFiles} as "rf"
	where "rf"."recording_id" = "recordings"."id"
		and "rf"."availability_status" <> ${DELETED}
)`;

function iso(date: Date | null): string | null {
	return date ? date.toISOString() : null;
}

function toRecordingResponse(row: RecordingRow, size: number): RecordingResponse {
	return {
		id: row.id,
		scheduleId: row.scheduleId,
		videoId: row.videoId,
		url: row.sourceUrl,
		title: row.title,
		channelName: row.channelName,
		thumbnailUrl: row.thumbnailUrl,
		status: row.status,
		quality: row.requestedQuality,
		actualQuality: row.actualQuality,
		liveFromStart: row.liveFromStart,
		waitForLive: row.waitForLive,
		maxWaitSeconds: row.maxWaitSeconds,
		endCondition: toEndCondition(row),
		notificationEnabled: row.notificationEnabled,
		stopReason: row.stopReason,
		retryCount: row.retryCount,
		errorCode: row.errorCode,
		errorMessage: row.errorMessage,
		protected: row.protected,
		totalFileSize: Number(size),
		requestedAt: row.requestedAt.toISOString(),
		startedAt: iso(row.startedAt),
		finishedAt: iso(row.finishedAt),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

/** 保存先ルートからのディレクトリ。ルートの外なら null（絶対パスは応答に出さない） */
function relativeDirectory(storageRoot: string | undefined, filePath: string): string | null {
	if (!storageRoot) return null;
	const relative = path.relative(storageRoot, path.dirname(filePath));
	if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
	return relative.split(path.sep).join('/');
}

function toFileResponse(row: FileRow, storageRoot: string | undefined): RecordingFileResponse {
	return {
		id: row.id,
		attemptId: row.attemptId,
		fileName: path.basename(row.filePath),
		directory: relativeDirectory(storageRoot, row.filePath),
		fileType: row.fileType,
		containerFormat: row.containerFormat,
		fileSize: row.fileSize,
		durationSeconds: row.durationSeconds,
		verificationStatus: row.verificationStatus,
		availabilityStatus: row.availabilityStatus,
		playable: isBrowserPlayable(row),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

type ListRecordingsQuery = {
	status?: RecordingStatus[];
	videoId?: string;
	scheduleId?: string[];
	/** タイトルの部分一致 */
	title?: string;
	/** チャンネル名の部分一致 */
	channel?: string;
	sort: 'createdAt' | 'startedAt' | 'finishedAt' | 'size';
	order: 'asc' | 'desc';
	limit: number;
	offset: number;
};

/** LIKE の特殊文字（% と _）を文字として扱う */
function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** 録画一覧（FR-011）。絞り込み・並び替え・ページネーション（オフセット方式） */
export function listRecordings(
	deps: ServiceDeps,
	query: ListRecordingsQuery,
): { items: RecordingResponse[]; total: number } {
	const conditions: SQL[] = [];
	if (query.status && query.status.length > 0) {
		conditions.push(inArray(recordings.status, query.status));
	}
	if (query.videoId) conditions.push(eq(recordings.videoId, query.videoId));
	if (query.scheduleId) conditions.push(inArray(recordings.scheduleId, query.scheduleId));
	if (query.title) {
		conditions.push(sql`${recordings.title} like ${`%${escapeLike(query.title)}%`} escape '\\'`);
	}
	if (query.channel) {
		conditions.push(
			sql`${recordings.channelName} like ${`%${escapeLike(query.channel)}%`} escape '\\'`,
		);
	}
	const where = conditions.length > 0 ? and(...conditions) : undefined;
	const sortColumn = {
		createdAt: recordings.createdAt,
		startedAt: recordings.startedAt,
		finishedAt: recordings.finishedAt,
		size: totalFileSize,
	}[query.sort];
	const direction = query.order === 'asc' ? asc : desc;
	// 未開始・未終了（null）の録画は、並び順の向きにかかわらず末尾に置く
	const nullsLast = sql`${sortColumn} is null`;
	const rows = deps.db
		.select({ recording: recordings, size: totalFileSize })
		.from(recordings)
		.where(where)
		.orderBy(
			// 合計サイズは null にならないため、null を末尾に置く並びは使わない
			...(query.sort === 'size' ? [] : [asc(nullsLast)]),
			direction(sortColumn),
			direction(recordings.id),
		)
		.limit(query.limit)
		.offset(query.offset)
		.all();
	const total = deps.db.select({ value: count() }).from(recordings).where(where).get()?.value ?? 0;
	return { items: rows.map((r) => toRecordingResponse(r.recording, r.size)), total };
}

/** ファイルが使えるとみなす状態と、アプリの外で消された・移された状態（§8.6） */
const AVAILABLE = 'available';
const MISSING = 'missing';

/**
 * ファイルが実際にあるかを確かめ、無ければ missing にする（履歴は消さない、§8.6）。
 * 戻ってきたファイルは available に戻す。録画中の録画のファイルは確かめない（呼び出し側で除く）
 */
function refreshAvailability(deps: ServiceDeps, file: FileRow): FileRow {
	if (file.availabilityStatus !== AVAILABLE && file.availabilityStatus !== MISSING) return file;
	let exists: boolean;
	try {
		exists = lstatSync(file.filePath, { throwIfNoEntry: false })?.isFile() ?? false;
	} catch {
		// 確かめられないときは状態を変えない
		return file;
	}
	const next = exists ? AVAILABLE : MISSING;
	if (next === file.availabilityStatus) return file;
	const now = (deps.now ?? (() => new Date()))();
	deps.db
		.update(recordingFiles)
		.set({ availabilityStatus: next, updatedAt: now })
		.where(
			and(
				eq(recordingFiles.id, file.id),
				eq(recordingFiles.availabilityStatus, file.availabilityStatus),
			),
		)
		.run();
	return { ...file, availabilityStatus: next, updatedAt: now };
}

/**
 * 保存先ルートが見えているか。外付けの保存先がマウントされていない間は、
 * ファイルが全部見つからないように見えるため、状態を変えない
 */
export function storageReachable(storageRoot: string | undefined): boolean {
	if (!storageRoot) return false;
	try {
		return lstatSync(storageRoot, { throwIfNoEntry: false })?.isDirectory() ?? false;
	} catch {
		return false;
	}
}

/** 録画詳細。ファイルの一覧を含む。終わった録画はファイルが実際にあるかを確かめる */
export function getRecordingDetail(
	deps: ServiceDeps & { storageRoot?: string },
	id: string,
): RecordingDetailResponse | undefined {
	const row = deps.db
		.select({ recording: recordings, size: totalFileSize })
		.from(recordings)
		.where(eq(recordings.id, id))
		.get();
	if (!row) return undefined;
	const files = deps.db
		.select()
		.from(recordingFiles)
		.where(eq(recordingFiles.recordingId, id))
		.orderBy(asc(recordingFiles.createdAt), asc(recordingFiles.id))
		.all()
		.map((file) =>
			isTerminalStatus(row.recording.status) && storageReachable(deps.storageRoot)
				? refreshAvailability(deps, file)
				: file,
		);
	return {
		...toRecordingResponse(row.recording, row.size),
		files: files.map((file) => toFileResponse(file, deps.storageRoot)),
	};
}

type RetryResult =
	| { ok: true; status: RecordingStatus }
	| { ok: false; error: 'not_found' | 'conflict' }
	| { ok: false; error: 'not_retryable'; status: RecordingStatus }
	| { ok: false; error: 'end_passed' }
	| { ok: false; error: 'orphan_unverified' };

function retryability(
	row: Pick<RecordingRow, 'status' | 'endType' | 'endAt' | 'errorCode'> | undefined,
	now: Date,
): RetryResult | undefined {
	if (!row) return { ok: false, error: 'not_found' };
	if (!(RETRYABLE_STATUSES as readonly RecordingStatus[]).includes(row.status)) {
		return { ok: false, error: 'not_retryable', status: row.status };
	}
	// 終了時刻を過ぎた録画は、待機キューへ戻してもすぐ missed になるため受け付けない
	if (row.endType === 'end_at' && row.endAt && row.endAt.getTime() <= now.getTime()) {
		return { ok: false, error: 'end_passed' };
	}
	// 前回の録画プロセスが止まったと確かめられていない。動いていれば二重に録画することになる
	if (row.errorCode === ORPHAN_UNVERIFIED) return { ok: false, error: 'orphan_unverified' };
	return undefined;
}

/** 再実行できるかを、容量の確認などの前に調べる。できるなら undefined */
export function checkRetryable(deps: ServiceDeps, id: string): RetryResult | undefined {
	const now = (deps.now ?? (() => new Date()))();
	return retryability(
		deps.db
			.select({
				status: recordings.status,
				endType: recordings.endType,
				endAt: recordings.endAt,
				errorCode: recordings.errorCode,
			})
			.from(recordings)
			.where(eq(recordings.id, id))
			.get(),
		now,
	);
}

/**
 * 失敗・中断した録画ジョブを、同じ設定のまま待機キューへ戻す（§11.3 retry）。
 * 自動リトライの回数（retryCount）と前回のエラーは消し、待機期限は再実行の時刻から数える。
 * 同じ動画の未終了の録画があれば、一意制約（§9.11）により conflict になる。
 */
export function retryRecording(deps: ServiceDeps, id: string): RetryResult {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	try {
		return deps.db.transaction((tx): RetryResult => {
			const current = tx.select().from(recordings).where(eq(recordings.id, id)).get();
			const refused = retryability(current, now);
			if (refused || !current) return refused ?? { ok: false, error: 'not_found' };
			const changed = tx
				.update(recordings)
				.set({
					status: 'queued',
					requestedAt: now,
					startedAt: null,
					finishedAt: null,
					// 前回の録画で決まった値。次の録画で改めて記録する
					actualQuality: null,
					outputDirectory: null,
					stopReason: null,
					stopRequestedAt: null,
					retryCount: 0,
					errorCode: null,
					errorMessage: null,
					updatedAt: now,
				})
				.where(and(eq(recordings.id, id), eq(recordings.status, current.status)))
				.run().changes;
			if (changed !== 1) return { ok: false, error: 'not_retryable', status: current.status };
			tx.insert(events)
				.values({
					id: newId(),
					recordingId: id,
					eventType: 'recording.retry_requested',
					severity: 'info',
					payload: JSON.stringify({ from: current.status, to: 'queued' }),
					createdAt: now,
				})
				.run();
			return { ok: true, status: 'queued' };
		});
	} catch (error) {
		if (isActiveVideoConflict(error)) return { ok: false, error: 'conflict' };
		throw error;
	}
}

type DeleteHistoryResult =
	| { ok: true }
	| { ok: false; error: 'not_found' }
	| { ok: false; error: 'active'; status: RecordingStatus }
	| { ok: false; error: 'has_files'; fileIds: string[] };

/**
 * 録画履歴を削除する（FR-011）。動画ファイルは削除しない。
 * 削除していないファイルが残る録画は拒否する。ファイルの行を消すと、そのファイルを API から
 * 管理できなくなるため（§15.7 ファイル ID を経由したアクセス）。先にファイルを削除してもらう。
 * 試行の記録は一緒に消え、イベントは録画との関連を外して残す。
 */
export function deleteRecordingHistory(deps: ServiceDeps, id: string): DeleteHistoryResult {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): DeleteHistoryResult => {
		const current = tx.select().from(recordings).where(eq(recordings.id, id)).get();
		if (!current) return { ok: false, error: 'not_found' };
		if (!isTerminalStatus(current.status)) {
			return { ok: false, error: 'active', status: current.status };
		}
		const remaining = tx
			.select({ id: recordingFiles.id })
			.from(recordingFiles)
			.where(
				and(eq(recordingFiles.recordingId, id), ne(recordingFiles.availabilityStatus, DELETED)),
			)
			.all();
		if (remaining.length > 0) {
			return { ok: false, error: 'has_files', fileIds: remaining.map((f) => f.id) };
		}
		tx.delete(recordingFiles).where(eq(recordingFiles.recordingId, id)).run();
		tx.delete(recordings)
			.where(and(eq(recordings.id, id), eq(recordings.status, current.status)))
			.run();
		tx.insert(events)
			.values({
				id: newId(),
				eventType: 'recording.history_deleted',
				severity: 'info',
				payload: JSON.stringify({ recordingId: id, videoId: current.videoId }),
				createdAt: now,
			})
			.run();
		return { ok: true };
	});
}

type DeleteFileResult =
	| { ok: true; file: RecordingFileResponse; alreadyDeleted: boolean; missing: boolean }
	| { ok: false; error: 'not_found' }
	| { ok: false; error: 'active'; status: RecordingStatus }
	| { ok: false; error: 'not_deletable' };

/**
 * 録画ファイルを削除する（§11.3、§15.7）。
 * 終了した録画の、保存先ルートの recordings/ か partial/ にある通常ファイルだけを消す。
 * 録画中（未終了）の録画のファイルと、一時ファイル・シンボリックリンク・ルート外のパスは拒否する。
 * ファイルの行は消さず availability_status を deleted にする（削除したことを履歴に残す）。
 */
export function deleteRecordingFile(
	deps: ServiceDeps & { storageRoot: string },
	recordingId: string,
	fileId: string,
): DeleteFileResult {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	const recording = deps.db.select().from(recordings).where(eq(recordings.id, recordingId)).get();
	const file = deps.db
		.select()
		.from(recordingFiles)
		.where(and(eq(recordingFiles.id, fileId), eq(recordingFiles.recordingId, recordingId)))
		.get();
	if (!recording || !file) return { ok: false, error: 'not_found' };
	if (!isTerminalStatus(recording.status)) {
		return { ok: false, error: 'active', status: recording.status };
	}
	if (file.availabilityStatus === DELETED) {
		return {
			ok: true,
			file: toFileResponse(file, deps.storageRoot),
			alreadyDeleted: true,
			missing: false,
		};
	}

	// 削除前の対象検証（§15.7）：許可ディレクトリの中の、シンボリックリンクでない通常ファイルだけ
	if (!isInDeletableDirectory(deps.storageRoot, file.filePath)) {
		return { ok: false, error: 'not_deletable' };
	}
	const stat = lstatSync(file.filePath, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) return { ok: false, error: 'not_deletable' };

	let missing = !stat;
	if (stat) {
		const removed = unlinkVerifiedFile(deps.storageRoot, file.filePath, stat);
		if (removed === 'changed') return { ok: false, error: 'not_deletable' };
		missing = removed === 'missing';
	}
	const updated = { ...file, availabilityStatus: DELETED, updatedAt: now };
	deps.db.transaction((tx) => {
		tx.update(recordingFiles)
			.set({ availabilityStatus: DELETED, updatedAt: now })
			.where(eq(recordingFiles.id, file.id))
			.run();
		tx.insert(events)
			.values({
				id: newId(),
				recordingId,
				eventType: 'recording.file_deleted',
				severity: 'info',
				payload: JSON.stringify({ fileId: file.id, fileType: file.fileType, missing }),
				createdAt: now,
			})
			.run();
	});
	return {
		ok: true,
		file: toFileResponse(updated, deps.storageRoot),
		alreadyDeleted: false,
		missing,
	};
}

type SetProtectionResult =
	| { ok: true; recording: RecordingResponse; changed: boolean }
	| { ok: false; error: 'not_found' };

/**
 * 録画の保護を付け外しする（§8.5）。保護を付けた録画は自動削除の対象外にする。
 * どの状態の録画にも付けられる（録画中に付けておけば、終わった後も自動削除しない）。
 * 同じ値を再送しても変えず、イベントも記録しない
 */
export function setRecordingProtection(
	deps: ServiceDeps,
	id: string,
	value: boolean,
): SetProtectionResult {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): SetProtectionResult => {
		const current = tx.select().from(recordings).where(eq(recordings.id, id)).get();
		if (!current) return { ok: false, error: 'not_found' };
		const changed = current.protected !== value;
		if (changed) {
			tx.update(recordings)
				.set({ protected: value, updatedAt: now })
				.where(eq(recordings.id, id))
				.run();
			tx.insert(events)
				.values({
					id: newId(),
					recordingId: id,
					eventType: value ? 'recording.protected' : 'recording.unprotected',
					severity: 'info',
					payload: null,
					createdAt: now,
				})
				.run();
		}
		const row = tx
			.select({ recording: recordings, size: totalFileSize })
			.from(recordings)
			.where(eq(recordings.id, id))
			.get();
		if (!row) return { ok: false, error: 'not_found' };
		return { ok: true, recording: toRecordingResponse(row.recording, row.size), changed };
	});
}

/** 自動削除の結果。deleted 以外では削除していない */
type AutoDeleteFileResult =
	| 'deleted'
	/** ファイルがアプリの外で消えていた。deleted にせず missing にする（§8.5、§8.6） */
	| 'missing'
	/** 録画の状態・保護・保持期間などの条件を満たさなくなった */
	| 'not_eligible'
	/** recordings/ の外、通常のファイルでない、検証の後に差し替えられた */
	| 'not_deletable';

/**
 * 保持期間を過ぎた完了録画の動画ファイルを 1 件、自動削除する（§8.5、§15.7）。
 * 対象の判定（auto-delete-policy.ts）の後に条件が変わっていないかを、削除の直前に DB で確かめ直す
 * （保護を付けられた、検証に失敗した、など）。削除できるのは保存先ルートの recordings/ にある通常のファイルだけで、
 * 部分ファイル（partial/）と一時ファイル（temporary/）は消さない。削除の手順は手動の削除（deleteRecordingFile）と同じ
 * unlinkVerifiedFile を使う。ファイルの行は消さず availability_status を deleted にし、イベントに記録する
 */
export function autoDeleteRecordingFile(
	deps: ServiceDeps & { storageRoot: string },
	target: { recordingId: string; fileId: string },
	isEligible: (recording: RecordingRow, files: FileRow[]) => boolean,
	detail: { retentionDays: number },
): AutoDeleteFileResult {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	const recording = deps.db
		.select()
		.from(recordings)
		.where(eq(recordings.id, target.recordingId))
		.get();
	const files = deps.db
		.select()
		.from(recordingFiles)
		.where(eq(recordingFiles.recordingId, target.recordingId))
		.all();
	const file = files.find((f) => f.id === target.fileId);
	if (!recording || !file || file.availabilityStatus !== AVAILABLE) return 'not_eligible';
	if (!isEligible(recording, files)) return 'not_eligible';

	// 削除前の対象検証（§15.7）：recordings/ の中の、シンボリックリンクでない通常ファイルだけ。
	// recordings/ 自体が保存先の外へのシンボリックリンクに差し替えられていても消さないよう、
	// 保存先ルートの中にあることも確かめる
	const onlyRecordings = ['recordings'] as const;
	if (
		!isInDeletableDirectory(deps.storageRoot, file.filePath, onlyRecordings) ||
		!isWithinStorageRoot(deps.storageRoot, file.filePath)
	) {
		return 'not_deletable';
	}
	const stat = lstatSync(file.filePath, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) return 'not_deletable';
	const removed = stat
		? unlinkVerifiedFile(deps.storageRoot, file.filePath, stat, onlyRecordings)
		: 'missing';
	if (removed === 'changed') return 'not_deletable';
	if (removed === 'missing') {
		// アプリの外で消えたファイルは、自動削除したことにしない（§8.6 の missing と区別する）
		deps.db
			.update(recordingFiles)
			.set({ availabilityStatus: MISSING, updatedAt: now })
			.where(and(eq(recordingFiles.id, file.id), eq(recordingFiles.availabilityStatus, AVAILABLE)))
			.run();
		return 'missing';
	}
	deps.db.transaction((tx) => {
		tx.update(recordingFiles)
			.set({ availabilityStatus: DELETED, updatedAt: now })
			.where(eq(recordingFiles.id, file.id))
			.run();
		tx.insert(events)
			.values({
				id: newId(),
				recordingId: recording.id,
				eventType: 'recording.file_auto_deleted',
				severity: 'info',
				payload: JSON.stringify({
					fileId: file.id,
					fileType: file.fileType,
					fileSize: file.fileSize,
					retentionDays: detail.retentionDays,
				}),
				createdAt: now,
			})
			.run();
	});
	return 'deleted';
}

/** 保存先ルートの中にあるか（シンボリックリンクを解決して確かめる） */
function isWithinStorageRoot(storageRoot: string, filePath: string): boolean {
	try {
		assertWithinRoot(storageRoot, filePath);
		return true;
	} catch (error) {
		if (
			error instanceof PathOutsideRootError ||
			(error as NodeJS.ErrnoException).code === 'ENOENT'
		) {
			return false;
		}
		throw error;
	}
}

/** 削除してよい置き場所。自動削除は完成ファイルの recordings/ に限る（部分ファイルを自動削除しない） */
type DeletableDirectory = (typeof DELETABLE_DIRECTORIES)[number];

/**
 * 許可ディレクトリ（既定は recordings/・partial/）の中にあるか。シンボリックリンクによる逸脱も含めて確かめる
 */
function isInDeletableDirectory(
	storageRoot: string,
	filePath: string,
	directories: readonly DeletableDirectory[] = DELETABLE_DIRECTORIES,
): boolean {
	return directories.some((directory) => {
		try {
			assertWithinRoot(path.join(storageRoot, directory), filePath);
			return true;
		} catch (error) {
			// 保存先のディレクトリが無い場合も、その場所のファイルではないとみなす
			if (
				error instanceof PathOutsideRootError ||
				(error as NodeJS.ErrnoException).code === 'ENOENT'
			) {
				return false;
			}
			throw error;
		}
	});
}

/**
 * 検証したファイルを削除する（§15.7）。検証から削除までの間に、途中のディレクトリをシンボリックリンクに
 * 差し替えられたり、ファイルを入れ替えられたりしていないかを、削除の直前に確かめ直す。
 * 許可ディレクトリの中かを確かめ直し、lstat の dev/ino を検証時のものと照合する（配信側の recording-file-access.ts と同じ照合）。
 * 一致しなければ削除せず changed を返す。照合の時点で無くなっていれば missing。
 * これは差し替えられる隙を狭める対策で、隙はゼロにはならない。最後の lstat と unlinkSync の間に差し替えられると
 * 防げない（Node.js にはディレクトリを開いたまま消す unlinkat が無い）。悪用には保存先（0700）に書き込める
 * 同じユーザーの権限が要り、脅威モデルの外とみなす
 */
export function unlinkVerifiedFile(
	storageRoot: string,
	filePath: string,
	verified: { dev: number; ino: number },
	directories: readonly DeletableDirectory[] = DELETABLE_DIRECTORIES,
): 'deleted' | 'missing' | 'changed' {
	if (!isInDeletableDirectory(storageRoot, filePath, directories)) return 'changed';
	const current = lstatSync(filePath, { throwIfNoEntry: false });
	if (!current) return 'missing';
	if (!current.isFile() || current.dev !== verified.dev || current.ino !== verified.ino) {
		return 'changed';
	}
	try {
		unlinkSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		return 'missing';
	}
	return 'deleted';
}

/** 録画ログの件数の上限（新しいものから返す） */
const MAX_LOG_EVENTS = 1_000;

function parsePayload(payload: string | null): unknown {
	if (payload === null) return null;
	try {
		return JSON.parse(payload);
	} catch {
		return null;
	}
}

/**
 * 録画ログ（§11.3 logs）。試行ごとの結果と、録画に関するイベントを時系列で返す。
 * yt-dlp の出力そのものは返さない（保存していない。秘密情報やパスを含みうるため）。
 */
export function getRecordingLogs(deps: ServiceDeps, id: string): RecordingLogsResponse | undefined {
	const recording = deps.db
		.select({ id: recordings.id })
		.from(recordings)
		.where(eq(recordings.id, id))
		.get();
	if (!recording) return undefined;
	const attempts = deps.db
		.select()
		.from(recordingAttempts)
		.where(eq(recordingAttempts.recordingId, id))
		.orderBy(asc(recordingAttempts.attemptNumber))
		.all();
	const recent = deps.db
		.select()
		.from(events)
		.where(eq(events.recordingId, id))
		.orderBy(desc(events.createdAt), desc(events.id))
		.limit(MAX_LOG_EVENTS)
		.all()
		.reverse();
	return {
		attempts: attempts.map((a) => ({
			id: a.id,
			attemptNumber: a.attemptNumber,
			status: a.status,
			startedAt: iso(a.startedAt),
			finishedAt: iso(a.finishedAt),
			exitCode: a.exitCode,
			exitSignal: a.exitSignal,
			errorMessage: a.errorMessage,
		})),
		events: recent.map((e) => ({
			id: e.id,
			eventType: e.eventType,
			severity: e.severity,
			payload: parsePayload(e.payload),
			createdAt: e.createdAt.toISOString(),
		})),
	};
}

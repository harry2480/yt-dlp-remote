import { randomUUID } from 'node:crypto';
import {
	ACTIVE_RECORDING_STATUSES,
	type CreateScheduleRequest,
	type ScheduleResponse,
	type ScheduleStatus,
	type UpdateScheduleRequest,
} from '@app/shared';
import { and, asc, desc, eq, gte, inArray, or } from 'drizzle-orm';
import { type AppDatabase, isActiveVideoConflict } from '../database/client';
import { events, recordings, schedules } from '../database/schema';
import { normalizeYouTubeUrl } from '../recording/youtube-url';

/**
 * 録画予約（要件定義 FR-002、FR-003、FR-010、§11.4、§9.11）。
 * SQLite を予約の正本とし、保存が完了してから成功を返す。実行はスケジューラー（#33）が行う。
 */

type ServiceDeps = {
	db: AppDatabase;
	now?: () => Date;
	newId?: () => string;
};

type ScheduleRow = typeof schedules.$inferSelect;

/** 過去の日時を指定した予約を受け付ける許容幅（端末と Mac の時計のずれ、送信の遅れ） */
const PAST_TOLERANCE_MS = 60 * 1_000;

/**
 * 実行を始めた（dispatched）予約を、同じ要求の再送の照合対象に含める期間。
 * 再送が届く前にスケジューラーが実行を始めても、登録済みの予約として返すため
 */
const DISPATCHED_REPLAY_WINDOW_MS = 10 * 60 * 1_000;

export type ScheduleError =
	| { code: 'invalid_url'; detail?: string }
	| { code: 'scheduled_in_past' }
	| { code: 'end_before_start' }
	| { code: 'conflict'; scheduleId?: string; recordingId?: string }
	| { code: 'not_found' }
	| { code: 'not_editable'; status: ScheduleStatus };

type Result<T> = ({ ok: true } & T) | { ok: false; error: ScheduleError };

type ScheduleValues = Omit<ScheduleRow, 'id' | 'status' | 'createdAt' | 'updatedAt'>;

export function toScheduleResponse(row: ScheduleRow): ScheduleResponse {
	return {
		id: row.id,
		videoId: row.videoId,
		url: row.sourceUrl,
		scheduledAt: row.scheduledAt.toISOString(),
		status: row.status,
		quality: row.quality,
		liveFromStart: row.liveFromStart,
		waitForLive: row.waitForLive,
		maxWaitSeconds: row.maxWaitSeconds,
		endCondition: toEndCondition(row),
		notificationEnabled: row.notificationEnabled,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

/** 終了条件の列を API の endCondition へ戻す（予約・録画で共通） */
export function toEndCondition(row: Pick<ScheduleRow, 'endType' | 'endAt' | 'durationSeconds'>) {
	switch (row.endType) {
		case 'end_at':
			if (!row.endAt) throw new Error('終了時刻指定なのに終了時刻がありません');
			return { type: 'end_at' as const, endAt: row.endAt.toISOString() };
		case 'duration':
			if (row.durationSeconds === null) throw new Error('録画時間指定なのに録画時間がありません');
			return { type: 'duration' as const, durationSeconds: row.durationSeconds };
		default:
			return { type: row.endType };
	}
}

function endConditionColumns(end: CreateScheduleRequest['endCondition']) {
	return {
		endType: end.type,
		endAt: end.type === 'end_at' ? new Date(end.endAt) : null,
		durationSeconds: end.type === 'duration' ? end.durationSeconds : null,
	};
}

function validateTimes(values: ScheduleValues, now: Date): ScheduleError | null {
	if (values.scheduledAt.getTime() < now.getTime() - PAST_TOLERANCE_MS) {
		return { code: 'scheduled_in_past' };
	}
	if (values.endType === 'end_at' && values.endAt && values.endAt <= values.scheduledAt) {
		return { code: 'end_before_start' };
	}
	return null;
}

/** 内容が同じ予約か（同じ要求の再送を見分ける） */
function hasSameContent(row: ScheduleRow, values: ScheduleValues): boolean {
	return (
		row.videoId === values.videoId &&
		row.scheduledAt.getTime() === values.scheduledAt.getTime() &&
		row.quality === values.quality &&
		row.liveFromStart === values.liveFromStart &&
		row.waitForLive === values.waitForLive &&
		row.maxWaitSeconds === values.maxWaitSeconds &&
		row.endType === values.endType &&
		(row.endAt?.getTime() ?? null) === (values.endAt?.getTime() ?? null) &&
		row.durationSeconds === values.durationSeconds &&
		row.notificationEnabled === values.notificationEnabled
	);
}

function recordEvent(
	db: Pick<AppDatabase, 'insert'>,
	newId: () => string,
	scheduleId: string,
	eventType: string,
	payload: unknown,
	now: Date,
) {
	db.insert(events)
		.values({
			id: newId(),
			scheduleId,
			eventType,
			severity: 'info',
			payload: JSON.stringify(payload),
			createdAt: now,
		})
		.run();
}

/**
 * 同じ要求の再送とみなせる既存の予約を探す。
 * 未実行の予約と、最近実行を始めた予約のうち、内容がまったく同じものを対象にする。
 * 複製では複製元そのものを対象から外す（複製元を返すと、複製できなかったことが成功に見えるため）。
 */
function findReplayed(
	deps: ServiceDeps,
	values: ScheduleValues,
	now: Date,
	excludeId?: string,
): ScheduleRow | undefined {
	return deps.db
		.select()
		.from(schedules)
		.where(
			and(
				eq(schedules.videoId, values.videoId),
				or(
					eq(schedules.status, 'scheduled'),
					and(
						eq(schedules.status, 'dispatched'),
						gte(schedules.createdAt, new Date(now.getTime() - DISPATCHED_REPLAY_WINDOW_MS)),
					),
				),
			),
		)
		.all()
		.find((row) => row.id !== excludeId && hasSameContent(row, values));
}

/** 409 の応答に、重複している予約・録画の ID を含める（クライアントが自分の登録かを確かめられるように） */
function describeConflict(deps: ServiceDeps, videoId: string): ScheduleError {
	const schedule = deps.db
		.select({ id: schedules.id })
		.from(schedules)
		.where(and(eq(schedules.videoId, videoId), eq(schedules.status, 'scheduled')))
		.get();
	const recording = deps.db
		.select({ id: recordings.id })
		.from(recordings)
		.where(
			and(eq(recordings.videoId, videoId), inArray(recordings.status, ACTIVE_RECORDING_STATUSES)),
		)
		.get();
	return { code: 'conflict', scheduleId: schedule?.id, recordingId: recording?.id };
}

/**
 * 予約を保存する。同じ動画の未完了の予約・未終了の録画があれば conflict。
 * 内容がまったく同じ予約が既にある場合は、同じ要求の再送とみなして既存の予約を返す（冪等性、§9.11）。
 * 再送の判定は入力の検証より先に行う（登録済みの予約が、再送の遅れで過去扱いにならないように）。
 */
function insertSchedule(
	deps: ServiceDeps,
	values: ScheduleValues,
	options: { excludeReplayId?: string } = {},
): Result<{ schedule: ScheduleRow; replayed: boolean }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	const replayed = findReplayed(deps, values, now, options.excludeReplayId);
	if (replayed) return { ok: true, schedule: replayed, replayed: true };
	const invalid = validateTimes(values, now);
	if (invalid) return { ok: false, error: invalid };

	const id = newId();
	try {
		const schedule = deps.db.transaction((tx) => {
			const row: ScheduleRow = {
				...values,
				id,
				status: 'scheduled',
				createdAt: now,
				updatedAt: now,
			};
			tx.insert(schedules).values(row).run();
			recordEvent(tx, newId, id, 'schedule.created', { videoId: values.videoId }, now);
			return row;
		});
		return { ok: true, schedule, replayed: false };
	} catch (error) {
		if (!isActiveVideoConflict(error)) throw error;
		return { ok: false, error: describeConflict(deps, values.videoId) };
	}
}

export function createSchedule(
	deps: ServiceDeps,
	input: CreateScheduleRequest,
): Result<{ schedule: ScheduleRow; replayed: boolean }> {
	const normalized = normalizeYouTubeUrl(input.url);
	if (!normalized.ok) {
		return { ok: false, error: { code: 'invalid_url', detail: normalized.error } };
	}
	return insertSchedule(deps, {
		videoId: normalized.videoId,
		sourceUrl: normalized.url,
		scheduledAt: new Date(input.scheduledAt),
		triggerType: 'time',
		quality: input.quality,
		liveFromStart: input.liveFromStart,
		waitForLive: input.waitForLive,
		maxWaitSeconds: input.maxWaitSeconds ?? null,
		outputDirectory: null,
		notificationEnabled: input.notificationEnabled,
		...endConditionColumns(input.endCondition),
	});
}

/** 予約一覧（開始日時の昇順） */
export function listSchedules(
	deps: ServiceDeps,
	query: { status?: ScheduleStatus[]; order?: 'asc' | 'desc'; limit: number; offset: number },
): ScheduleRow[] {
	const direction = query.order === 'desc' ? desc : asc;
	return deps.db
		.select()
		.from(schedules)
		.where(
			query.status && query.status.length > 0 ? inArray(schedules.status, query.status) : undefined,
		)
		.orderBy(direction(schedules.scheduledAt), direction(schedules.createdAt))
		.limit(query.limit)
		.offset(query.offset)
		.all();
}

export function getSchedule(deps: ServiceDeps, id: string): ScheduleRow | undefined {
	return deps.db.select().from(schedules).where(eq(schedules.id, id)).get();
}

/**
 * 未実行（scheduled）の予約を変更する。実行を開始した予約は変更できない（FR-010）。
 * 同じ内容を再送しても結果は変わらない。
 */
export function updateSchedule(
	deps: ServiceDeps,
	id: string,
	patch: UpdateScheduleRequest,
): Result<{ schedule: ScheduleRow }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): Result<{ schedule: ScheduleRow }> => {
		const current = tx.select().from(schedules).where(eq(schedules.id, id)).get();
		if (!current) return { ok: false, error: { code: 'not_found' } };
		if (current.status !== 'scheduled') {
			return { ok: false, error: { code: 'not_editable', status: current.status } };
		}
		const changes: Partial<ScheduleRow> = {
			...(patch.scheduledAt !== undefined ? { scheduledAt: new Date(patch.scheduledAt) } : {}),
			...(patch.quality !== undefined ? { quality: patch.quality } : {}),
			...(patch.liveFromStart !== undefined ? { liveFromStart: patch.liveFromStart } : {}),
			...(patch.waitForLive !== undefined ? { waitForLive: patch.waitForLive } : {}),
			...(patch.maxWaitSeconds !== undefined ? { maxWaitSeconds: patch.maxWaitSeconds } : {}),
			...(patch.notificationEnabled !== undefined
				? { notificationEnabled: patch.notificationEnabled }
				: {}),
			...(patch.endCondition ? endConditionColumns(patch.endCondition) : {}),
			updatedAt: now,
		};
		const next: ScheduleRow = { ...current, ...changes };
		// 開始日時を変えない変更では、既に過ぎた開始日時を理由に拒否しない
		const invalid = validateTimes(
			next,
			patch.scheduledAt !== undefined
				? now
				: new Date(Math.min(now.getTime(), next.scheduledAt.getTime())),
		);
		if (invalid) return { ok: false, error: invalid };
		const changed = tx
			.update(schedules)
			// 変更する列だけを更新する（status を含めず、重複防止のトリガーを不要に評価しない）
			.set(changes)
			.where(and(eq(schedules.id, id), eq(schedules.status, 'scheduled')))
			.run().changes;
		if (changed !== 1) return notEditable(tx, id);
		recordEvent(tx, newId, id, 'schedule.updated', { fields: Object.keys(patch) }, now);
		return { ok: true, schedule: next };
	});
}

/** 条件付き更新が空振りした場合に、読み直した状態で変更不可を返す */
function notEditable(
	db: Pick<AppDatabase, 'select'>,
	id: string,
): { ok: false; error: ScheduleError } {
	const latest = db.select().from(schedules).where(eq(schedules.id, id)).get();
	if (!latest) return { ok: false, error: { code: 'not_found' } };
	return { ok: false, error: { code: 'not_editable', status: latest.status } };
}

/** 未実行の予約を取り消す。取り消し済みなら同じ結果を返す（冪等） */
export function cancelSchedule(deps: ServiceDeps, id: string): Result<{ schedule: ScheduleRow }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): Result<{ schedule: ScheduleRow }> => {
		const current = tx.select().from(schedules).where(eq(schedules.id, id)).get();
		if (!current) return { ok: false, error: { code: 'not_found' } };
		if (current.status === 'cancelled') return { ok: true, schedule: current };
		if (current.status !== 'scheduled') {
			return { ok: false, error: { code: 'not_editable', status: current.status } };
		}
		const changed = tx
			.update(schedules)
			.set({ status: 'cancelled', updatedAt: now })
			.where(and(eq(schedules.id, id), eq(schedules.status, 'scheduled')))
			.run().changes;
		if (changed !== 1) return notEditable(tx, id);
		recordEvent(tx, newId, id, 'schedule.cancelled', {}, now);
		return { ok: true, schedule: { ...current, status: 'cancelled', updatedAt: now } };
	});
}

/**
 * 予約を複製する。開始日時だけを変えられる。状態は scheduled から始まる。
 * 終了時刻指定（end_at）の予約は、開始日時を動かした分だけ終了時刻も動かす（録画する長さを保つ）。
 */
export function duplicateSchedule(
	deps: ServiceDeps,
	id: string,
	overrides: { scheduledAt?: string },
): Result<{ schedule: ScheduleRow; replayed: boolean }> {
	const source = getSchedule(deps, id);
	if (!source) return { ok: false, error: { code: 'not_found' } };
	const {
		id: _id,
		status: _status,
		createdAt: _createdAt,
		updatedAt: _updatedAt,
		...values
	} = source;
	const scheduledAt = overrides.scheduledAt ? new Date(overrides.scheduledAt) : source.scheduledAt;
	const shiftMs = scheduledAt.getTime() - source.scheduledAt.getTime();
	return insertSchedule(
		deps,
		{
			...values,
			scheduledAt,
			endAt: source.endAt ? new Date(source.endAt.getTime() + shiftMs) : null,
		},
		{ excludeReplayId: source.id },
	);
}

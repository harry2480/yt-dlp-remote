import { randomUUID } from 'node:crypto';
import type {
	CreateScheduleRequest,
	ScheduleResponse,
	ScheduleStatus,
	UpdateScheduleRequest,
} from '@app/shared';
import { and, asc, eq } from 'drizzle-orm';
import { type AppDatabase, isActiveVideoConflict } from '../database/client';
import { events, schedules } from '../database/schema';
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

export type ScheduleError =
	| { code: 'invalid_url'; detail?: string }
	| { code: 'scheduled_in_past' }
	| { code: 'end_before_start' }
	| { code: 'conflict' }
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

function toEndCondition(row: Pick<ScheduleRow, 'endType' | 'endAt' | 'durationSeconds'>) {
	switch (row.endType) {
		case 'end_at':
			return { type: 'end_at' as const, endAt: (row.endAt ?? new Date(0)).toISOString() };
		case 'duration':
			return { type: 'duration' as const, durationSeconds: row.durationSeconds ?? 0 };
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
 * 予約を保存する。同じ動画の未完了の予約・未終了の録画があれば conflict。
 * ただし内容がまったく同じ未実行の予約がある場合は、同じ要求の再送とみなして既存の予約を返す（冪等性、§9.11）。
 */
function insertSchedule(
	deps: ServiceDeps,
	values: ScheduleValues,
): Result<{ schedule: ScheduleRow; replayed: boolean }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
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
		const existing = deps.db
			.select()
			.from(schedules)
			.where(and(eq(schedules.videoId, values.videoId), eq(schedules.status, 'scheduled')))
			.get();
		if (existing && hasSameContent(existing, values)) {
			return { ok: true, schedule: existing, replayed: true };
		}
		return { ok: false, error: { code: 'conflict' } };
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
	query: { status?: ScheduleStatus; limit: number; offset: number },
): ScheduleRow[] {
	return deps.db
		.select()
		.from(schedules)
		.where(query.status ? eq(schedules.status, query.status) : undefined)
		.orderBy(asc(schedules.scheduledAt), asc(schedules.createdAt))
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
		const next: ScheduleRow = {
			...current,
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
			.set(next)
			.where(and(eq(schedules.id, id), eq(schedules.status, 'scheduled')))
			.run().changes;
		if (changed !== 1)
			return { ok: false, error: { code: 'not_editable', status: current.status } };
		recordEvent(tx, newId, id, 'schedule.updated', { fields: Object.keys(patch) }, now);
		return { ok: true, schedule: next };
	});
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
		if (changed !== 1)
			return { ok: false, error: { code: 'not_editable', status: current.status } };
		recordEvent(tx, newId, id, 'schedule.cancelled', {}, now);
		return { ok: true, schedule: { ...current, status: 'cancelled', updatedAt: now } };
	});
}

/** 予約を複製する。開始日時だけを変えられる。状態は scheduled から始まる */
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
	return insertSchedule(deps, {
		...values,
		...(overrides.scheduledAt ? { scheduledAt: new Date(overrides.scheduledAt) } : {}),
	});
}

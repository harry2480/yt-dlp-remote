import { randomUUID } from 'node:crypto';
import type { CreateRecordingRequest, RecordingStatus } from '@app/shared';
import { and, eq } from 'drizzle-orm';
import { type AppDatabase, isActiveVideoConflict } from '../database/client';
import { events, recordings } from '../database/schema';
import { canTransition } from '../recording/status-transition';
import { normalizeYouTubeUrl } from '../recording/youtube-url';
import type { CapacityStatus } from '../storage/capacity';

/**
 * 即時録画の受付（要件定義 FR-001、§7.3、§9.11）。
 * 録画要求を DB に永続化するだけで、録画の実行は録画ワーカーが行う。
 */

type ServiceDeps = {
	db: AppDatabase;
	now?: () => Date;
	newId?: () => string;
};

type CreateResult =
	| { ok: true; id: string; status: RecordingStatus }
	| { ok: false; error: 'invalid_url' | 'conflict'; detail?: string };

export function createImmediateRecording(
	deps: ServiceDeps,
	input: CreateRecordingRequest,
): CreateResult {
	const normalized = normalizeYouTubeUrl(input.url);
	if (!normalized.ok) {
		return { ok: false, error: 'invalid_url', detail: normalized.error };
	}

	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	const id = newId();
	const end = input.endCondition;

	try {
		deps.db.transaction((tx) => {
			tx.insert(recordings)
				.values({
					id,
					scheduleId: null,
					videoId: normalized.videoId,
					sourceUrl: normalized.url,
					status: 'queued',
					requestedQuality: input.quality,
					liveFromStart: input.liveFromStart,
					waitForLive: input.waitForLive,
					maxWaitSeconds: input.maxWaitSeconds ?? null,
					endType: end.type,
					endAt: end.type === 'end_at' ? new Date(end.endAt) : null,
					durationSeconds: end.type === 'duration' ? end.durationSeconds : null,
					notificationEnabled: input.notificationEnabled,
					requestedAt: now,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			tx.insert(events)
				.values({
					id: newId(),
					recordingId: id,
					eventType: 'recording.requested',
					severity: 'info',
					payload: JSON.stringify({ videoId: normalized.videoId }),
					createdAt: now,
				})
				.run();
		});
	} catch (error) {
		if (isActiveVideoConflict(error)) {
			return { ok: false, error: 'conflict' };
		}
		throw error;
	}

	return { ok: true, id, status: 'queued' };
}

type StopResult =
	| {
			ok: true;
			status: RecordingStatus;
			signalWorker: boolean;
			/** この要求で状態が変わったか（既に stopping だった場合は false） */
			changed: boolean;
	  }
	| { ok: false; error: 'not_found' | 'not_stoppable'; status?: RecordingStatus };

/**
 * 録画の停止要求を記録する（FR-007、§7.2）。
 * 実行前（queued）のジョブはそのまま cancelled にし、実行中のジョブは stopping にして録画ワーカーに止めさせる。
 * 停止理由を user_requested として記録するため、停止したジョブは自動で再試行されない（§7.5）。
 */
export function requestRecordingStop(deps: ServiceDeps, id: string): StopResult {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx) => {
		const current = tx.select().from(recordings).where(eq(recordings.id, id)).get();
		if (!current) return { ok: false, error: 'not_found' } as const;
		// 既に停止処理中なら同じ結果を返す（冪等）
		if (current.status === 'stopping') {
			return { ok: true, status: current.status, signalWorker: true, changed: false } as const;
		}
		const next: RecordingStatus | undefined =
			current.status === 'queued'
				? 'cancelled'
				: canTransition(current.status, 'stopping')
					? 'stopping'
					: undefined;
		if (!next) return { ok: false, error: 'not_stoppable', status: current.status } as const;

		const changed = tx
			.update(recordings)
			.set({
				status: next,
				stopReason: 'user_requested',
				stopRequestedAt: now,
				...(next === 'cancelled' ? { finishedAt: now } : {}),
				updatedAt: now,
			})
			.where(and(eq(recordings.id, id), eq(recordings.status, current.status)))
			.run().changes;
		if (changed !== 1)
			return { ok: false, error: 'not_stoppable', status: current.status } as const;
		tx.insert(events)
			.values({
				id: newId(),
				recordingId: id,
				eventType: 'recording.status_changed',
				severity: 'info',
				payload: JSON.stringify({ from: current.status, to: next, stopReason: 'user_requested' }),
				createdAt: now,
			})
			.run();
		return { ok: true, status: next, signalWorker: next === 'stopping', changed: true } as const;
	});
}

/** 容量不足で録画を受け付けなかったことを events に記録する（§8.5） */
export function recordStorageShortage(deps: ServiceDeps, status: CapacityStatus): void {
	const now = (deps.now ?? (() => new Date()))();
	deps.db
		.insert(events)
		.values({
			id: (deps.newId ?? randomUUID)(),
			eventType: 'storage.insufficient',
			severity: 'error',
			payload: JSON.stringify({
				freeBytes: status.freeBytes,
				requiredBytes: status.requiredBytes,
				minimumFreeBytes: status.minimumFreeBytes,
				workingBytes: status.workingBytes,
			}),
			createdAt: now,
		})
		.run();
}

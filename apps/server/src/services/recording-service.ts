import { randomUUID } from 'node:crypto';
import type { CreateRecordingRequest, RecordingStatus } from '@app/shared';
import { type AppDatabase, isActiveVideoConflict } from '../database/client';
import { events, recordings } from '../database/schema';
import { normalizeYouTubeUrl } from '../recording/youtube-url';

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

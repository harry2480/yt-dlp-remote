import { describe, expect, it } from 'vitest';
import { buildNotification, type NotificationSource } from './notification-rules';

const POLICY = { retryMaxAttempts: 3, scheduleDelayThresholdMs: 5 * 60_000 };

function source(eventType: string, payload: unknown = {}, extra: Partial<NotificationSource> = {}) {
	return {
		eventType,
		payload: JSON.stringify(payload),
		recordingId: 'rec-1',
		scheduleId: null,
		videoId: 'dQw4w9WgXcQ',
		title: '配信のタイトル',
		retryCount: 0,
		...extra,
	} satisfies NotificationSource;
}

describe('通知の対象（§18.2）', () => {
	it('要件定義の通知対象をそれぞれの種類で知らせる', () => {
		const cases: [NotificationSource, string][] = [
			[source('schedule.created', {}, { recordingId: null, scheduleId: 's1' }), 'schedule_created'],
			[
				source('recording.status_changed', { from: 'starting', to: 'recording' }),
				'recording_started',
			],
			[source('recording.finished', { status: 'completed' }), 'recording_completed'],
			[
				source('recording.finished', { status: 'failed', stopReason: 'process_error' }),
				'recording_failed',
			],
			[source('recording.finished', { status: 'interrupted' }), 'recording_interrupted'],
			[source('recording.finished', { status: 'partial' }), 'recording_partial'],
			[source('recording.finished', { status: 'failed' }, { retryCount: 3 }), 'retry_exhausted'],
			[
				source('storage.insufficient', { freeBytes: 1 }, { recordingId: null }),
				'storage_insufficient',
			],
			[source('recording.quality_fallback'), 'quality_fallback'],
			[source('recording.live_from_start_failed'), 'live_from_start_failed'],
			[
				source('schedule.dispatched', { delayMs: 10 * 60_000 }, { scheduleId: 's1' }),
				'schedule_delayed',
			],
			[source('schedule.missed', {}, { scheduleId: 's1' }), 'schedule_missed'],
		];
		for (const [input, kind] of cases) {
			expect([input.eventType, buildNotification(input, POLICY)?.kind]).toEqual([
				input.eventType,
				kind,
			]);
		}
	});

	it('通知の対象でない記録は null（途中の状態変化・短い遅延・設定の変更など）', () => {
		expect(
			buildNotification(source('recording.status_changed', { to: 'waiting' }), POLICY),
		).toBeNull();
		expect(buildNotification(source('schedule.dispatched', { delayMs: 1_000 }), POLICY)).toBeNull();
		expect(buildNotification(source('settings.updated'), POLICY)).toBeNull();
		expect(
			buildNotification(source('recording.finished', { status: 'cancelled' }), POLICY),
		).toBeNull();
	});

	it('同じ録画の同じ種類は同じ重複キーにし、容量不足は全体で 1 つのキーにする', () => {
		const started = source('recording.status_changed', { to: 'recording' });
		expect(buildNotification(started, POLICY)?.dedupeKey).toBe(
			buildNotification({ ...started }, POLICY)?.dedupeKey,
		);
		expect(buildNotification(started, POLICY)?.dedupeKey).not.toBe(
			buildNotification({ ...started, recordingId: 'rec-2' }, POLICY)?.dedupeKey,
		);
		expect(
			buildNotification(source('storage.insufficient', {}, { recordingId: 'a' }), POLICY)
				?.dedupeKey,
		).toBe(
			buildNotification(source('storage.insufficient', {}, { recordingId: 'b' }), POLICY)
				?.dedupeKey,
		);
	});

	it('タイトルのメンションや書式を無効にし、動画の URL を添える', () => {
		const message = buildNotification(
			source('recording.finished', { status: 'completed' }, { title: '@everyone **告知** <@123>' }),
			POLICY,
		)?.message;
		expect(message).not.toContain('@everyone');
		expect(message).not.toContain('<@123>');
		expect(message).toContain('<https://www.youtube.com/watch?v=dQw4w9WgXcQ>');
	});

	it('想定外の理由の文字列は文面に入れない', () => {
		const message = buildNotification(
			source('recording.finished', { status: 'failed', stopReason: 'https://evil.example/x' }),
			POLICY,
		)?.message;
		expect(message).not.toContain('evil.example');
	});
});

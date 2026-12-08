import type { RecordingResponse } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { isStandaloneWaitingRecording } from './queries';

/** 予約画面の「配信開始を待っている録画」に出す録画の判定（要件定義 §12.5） */

function recording(overrides: Partial<RecordingResponse> = {}): RecordingResponse {
	return {
		id: 'rec-1',
		scheduleId: null,
		videoId: 'dQw4w9WgXcQ',
		url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		title: null,
		channelName: null,
		thumbnailUrl: null,
		status: 'waiting',
		quality: '1080p',
		actualQuality: null,
		liveFromStart: true,
		waitForLive: true,
		maxWaitSeconds: null,
		endCondition: { type: 'stream_end' },
		notificationEnabled: false,
		stopReason: null,
		retryCount: 0,
		errorCode: null,
		errorMessage: null,
		protected: false,
		totalFileSize: 0,
		requestedAt: '2026-12-01T00:00:00.000Z',
		startedAt: null,
		finishedAt: null,
		createdAt: '2026-12-01T00:00:00.000Z',
		updatedAt: '2026-12-01T00:00:00.000Z',
		...overrides,
	};
}

describe('isStandaloneWaitingRecording', () => {
	it('配信開始待機で登録し、配信の開始を待っている録画を出す', () => {
		expect(isStandaloneWaitingRecording(recording())).toBe(true);
		// 受け付けた直後（待ち始める前）も出す
		expect(isStandaloneWaitingRecording(recording({ status: 'queued' }))).toBe(true);
	});

	it('配信開始前に再試行して待ち続けている録画も出す', () => {
		expect(isStandaloneWaitingRecording(recording({ status: 'retrying' }))).toBe(true);
		expect(isStandaloneWaitingRecording(recording({ status: 'starting' }))).toBe(true);
	});

	it('一度録画を始めた後の再試行は出さない', () => {
		const startedAt = '2026-12-01T00:05:00.000Z';
		expect(isStandaloneWaitingRecording(recording({ status: 'retrying', startedAt }))).toBe(false);
		expect(isStandaloneWaitingRecording(recording({ status: 'starting', startedAt }))).toBe(false);
	});

	it('予約から作られた録画は「終わった予約」に出るので出さない', () => {
		expect(isStandaloneWaitingRecording(recording({ scheduleId: 'sch-1' }))).toBe(false);
	});

	it('配信開始を待たない録画（即時録画）は出さない', () => {
		expect(isStandaloneWaitingRecording(recording({ status: 'queued', waitForLive: false }))).toBe(
			false,
		);
	});

	it('録画が始まった後や終わった録画は出さない', () => {
		const startedAt = '2026-12-01T00:05:00.000Z';
		for (const status of ['recording', 'stopping', 'processing', 'completed'] as const) {
			expect(isStandaloneWaitingRecording(recording({ status, startedAt }))).toBe(false);
		}
		// 配信が始まらずに終わった録画も出さない
		for (const status of ['missed', 'cancelled', 'failed'] as const) {
			expect(isStandaloneWaitingRecording(recording({ status }))).toBe(false);
		}
	});
});

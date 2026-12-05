import { describe, expect, it } from 'vitest';
import { buildRequest, type NewRecordingForm } from './build-request';

const NOW = new Date('2026-12-05T12:00:00Z'); // 21:00 JST
const URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

function form(overrides: Partial<NewRecordingForm> = {}): NewRecordingForm {
	return {
		url: URL,
		mode: 'now',
		scheduledAt: '',
		endType: 'stream_end',
		endAt: '',
		durationMinutes: '',
		quality: '1080p',
		liveFromStart: true,
		waitForLive: true,
		maxWaitMinutes: '',
		notificationEnabled: false,
		...overrides,
	};
}

describe('buildRequest', () => {
	it('即時録画は配信開始を待たずに録画 API へ送る', () => {
		expect(buildRequest(form({ maxWaitMinutes: '30' }), NOW)).toEqual({
			ok: true,
			kind: 'recording',
			body: {
				url: URL,
				quality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endCondition: { type: 'stream_end' },
				notificationEnabled: false,
			},
		});
	});

	it('配信開始待機は待機の上限を秒にして送る', () => {
		const result = buildRequest(form({ mode: 'wait', maxWaitMinutes: '90' }), NOW);
		expect(result).toMatchObject({
			ok: true,
			kind: 'recording',
			body: { waitForLive: true, maxWaitSeconds: 5400 },
		});
	});

	it('予約録画は Asia/Tokyo の開始日時で予約 API へ送る', () => {
		const result = buildRequest(
			form({
				mode: 'schedule',
				scheduledAt: '2026-12-20T18:00',
				endType: 'end_at',
				endAt: '2026-12-20T20:30',
				waitForLive: false,
			}),
			NOW,
		);
		expect(result).toMatchObject({
			ok: true,
			kind: 'schedule',
			body: {
				scheduledAt: '2026-12-20T18:00:00+09:00',
				waitForLive: false,
				endCondition: { type: 'end_at', endAt: '2026-12-20T20:30:00+09:00' },
			},
		});
	});

	it('録画時間は分から秒にする', () => {
		expect(buildRequest(form({ endType: 'duration', durationMinutes: '120' }), NOW)).toMatchObject({
			ok: true,
			body: { endCondition: { type: 'duration', durationSeconds: 7200 } },
		});
	});

	it('入力の誤りはメッセージを返し、送らない', () => {
		const cases: Partial<NewRecordingForm>[] = [
			{ url: '  ' },
			{ mode: 'schedule', scheduledAt: '' },
			{ mode: 'schedule', scheduledAt: '2026-12-05T20:59' },
			{ endType: 'end_at', endAt: '2026-12-05T20:00' },
			{
				mode: 'schedule',
				scheduledAt: '2026-12-20T18:00',
				endType: 'end_at',
				endAt: '2026-12-20T17:00',
			},
			{ endType: 'duration', durationMinutes: '0' },
			{ endType: 'duration', durationMinutes: '1441' },
			{ endType: 'duration', durationMinutes: '1.5' },
			{ mode: 'wait', maxWaitMinutes: '-1' },
		];
		for (const overrides of cases) {
			const result = buildRequest(form(overrides), NOW);
			expect(result.ok, JSON.stringify(overrides)).toBe(false);
		}
	});
});

import type { ScheduleResponse } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { buildDuplicate, buildScheduleUpdate, scheduleToForm } from './schedule-form';

const NOW = new Date('2026-12-05T12:00:00Z');

const schedule: ScheduleResponse = {
	id: 's1',
	videoId: 'dQw4w9WgXcQ',
	url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
	scheduledAt: '2026-12-20T09:00:00.000Z',
	status: 'scheduled',
	quality: '720p',
	liveFromStart: false,
	waitForLive: true,
	maxWaitSeconds: 1800,
	endCondition: { type: 'end_at', endAt: '2026-12-20T11:30:00.000Z' },
	notificationEnabled: true,
	createdAt: '2026-12-01T00:00:00.000Z',
	updatedAt: '2026-12-01T00:00:00.000Z',
};

describe('scheduleToForm / buildScheduleUpdate', () => {
	const initial = scheduleToForm(schedule);

	it('予約の内容を日本時間の入力にする', () => {
		expect(initial).toMatchObject({
			scheduledAt: '2026-12-20T18:00',
			endType: 'end_at',
			endAt: '2026-12-20T20:30',
			maxWaitMinutes: '30',
		});
	});

	it('変えた項目だけを送る', () => {
		expect(buildScheduleUpdate({ ...initial, quality: '1080p' }, initial, schedule, NOW)).toEqual({
			ok: true,
			body: { quality: '1080p' },
		});
		expect(
			buildScheduleUpdate({ ...initial, scheduledAt: '2026-12-20T19:00' }, initial, schedule, NOW),
		).toEqual({ ok: true, body: { scheduledAt: '2026-12-20T19:00:00+09:00' } });
		expect(buildScheduleUpdate(initial, initial, schedule, NOW).ok).toBe(false);
	});

	it('分に丸められない秒単位の値は、触らなければ送らない', () => {
		const odd = {
			...schedule,
			maxWaitSeconds: 20,
			endCondition: { type: 'duration' as const, durationSeconds: 90 },
		};
		const form = scheduleToForm(odd);
		expect(buildScheduleUpdate({ ...form, notificationEnabled: false }, form, odd, NOW)).toEqual({
			ok: true,
			body: { notificationEnabled: false },
		});
	});

	it('待機時間を空にすると既定値に戻す（null を送る）', () => {
		const result = buildScheduleUpdate({ ...initial, maxWaitMinutes: '' }, initial, schedule, NOW);
		expect(result).toEqual({ ok: true, body: { maxWaitSeconds: null } });
	});

	it('過去の日時や、開始より前の終了日時には変更できない', () => {
		expect(
			buildScheduleUpdate({ ...initial, scheduledAt: '2026-12-05T20:00' }, initial, schedule, NOW)
				.ok,
		).toBe(false);
		expect(
			buildScheduleUpdate({ ...initial, scheduledAt: '2026-12-20T21:00' }, initial, schedule, NOW)
				.ok,
		).toBe(false);
	});
});

describe('buildDuplicate', () => {
	it('未来の日時だけを受け付ける', () => {
		expect(buildDuplicate('2026-12-27T18:00', NOW)).toEqual({
			ok: true,
			body: { scheduledAt: '2026-12-27T18:00:00+09:00' },
		});
		expect(buildDuplicate('', NOW).ok).toBe(false);
		expect(buildDuplicate('2026-12-05T20:00', NOW).ok).toBe(false);
	});
});

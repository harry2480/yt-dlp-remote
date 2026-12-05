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
	it('予約の内容を日本時間の入力にし、そのまま送れば同じ内容になる', () => {
		const form = scheduleToForm(schedule);
		expect(form).toMatchObject({
			scheduledAt: '2026-12-20T18:00',
			endType: 'end_at',
			endAt: '2026-12-20T20:30',
			maxWaitMinutes: '30',
		});
		expect(buildScheduleUpdate(form, NOW)).toEqual({
			ok: true,
			body: {
				scheduledAt: '2026-12-20T18:00:00+09:00',
				quality: '720p',
				liveFromStart: false,
				waitForLive: true,
				maxWaitSeconds: 1800,
				endCondition: { type: 'end_at', endAt: '2026-12-20T20:30:00+09:00' },
				notificationEnabled: true,
			},
		});
	});

	it('待機時間を空にすると既定値に戻す（null を送る）', () => {
		const form = { ...scheduleToForm(schedule), maxWaitMinutes: '' };
		const result = buildScheduleUpdate(form, NOW);
		expect(result.ok && result.body.maxWaitSeconds).toBeNull();
	});

	it('過去の日時には変更できない', () => {
		const form = { ...scheduleToForm(schedule), scheduledAt: '2026-12-05T20:00' };
		expect(buildScheduleUpdate(form, NOW).ok).toBe(false);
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

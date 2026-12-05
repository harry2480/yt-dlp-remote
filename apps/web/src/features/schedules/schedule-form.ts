import type { ScheduleResponse, UpdateScheduleRequest } from '@app/shared';
import { buildRequest, type NewRecordingForm } from '@/features/new-recording/build-request';
import { tokyoLocalToIso, toTokyoLocal } from '@/lib/datetime';

/** 予約の内容を入力欄の値にする（予約の編集、要件定義 §12.5） */
export function scheduleToForm(schedule: ScheduleResponse): NewRecordingForm {
	const end = schedule.endCondition;
	return {
		url: schedule.url,
		mode: 'schedule',
		scheduledAt: toTokyoLocal(new Date(schedule.scheduledAt)),
		endType: end.type,
		endAt: end.type === 'end_at' ? toTokyoLocal(new Date(end.endAt)) : '',
		durationMinutes: end.type === 'duration' ? String(Math.round(end.durationSeconds / 60)) : '',
		quality: schedule.quality,
		liveFromStart: schedule.liveFromStart,
		waitForLive: schedule.waitForLive,
		maxWaitMinutes:
			schedule.maxWaitSeconds === null ? '' : String(Math.round(schedule.maxWaitSeconds / 60)),
		notificationEnabled: schedule.notificationEnabled,
	};
}

/** 入力から PATCH /schedules/:id の本文を作る。URL（動画）は変えられない */
export function buildScheduleUpdate(
	form: NewRecordingForm,
	now: Date,
): { ok: true; body: UpdateScheduleRequest } | { ok: false; message: string } {
	const built = buildRequest({ ...form, mode: 'schedule' }, now);
	if (!built.ok) return built;
	if (built.kind !== 'schedule') return { ok: false, message: '開始日時を入力してください' };
	const { url: _url, ...rest } = built.body;
	// 待機時間を空にしたら既定値に戻す（null で消す）
	return { ok: true, body: { ...rest, maxWaitSeconds: rest.maxWaitSeconds ?? null } };
}

/** 複製の開始日時。空なら null、過去なら誤り */
export function buildDuplicate(
	scheduledAt: string,
	now: Date,
): { ok: true; body: { scheduledAt: string } } | { ok: false; message: string } {
	const iso = tokyoLocalToIso(scheduledAt);
	if (!iso) return { ok: false, message: '開始日時を入力してください' };
	if (Date.parse(iso) <= now.getTime()) {
		return { ok: false, message: '開始日時には未来の日時を指定してください' };
	}
	return { ok: true, body: { scheduledAt: iso } };
}

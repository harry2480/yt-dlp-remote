import {
	type ScheduleResponse,
	type UpdateScheduleRequest,
	updateScheduleRequestSchema,
} from '@app/shared';
import {
	buildEndCondition,
	type NewRecordingForm,
	parseMinutes,
} from '@/features/new-recording/build-request';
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

/**
 * 入力から PATCH /schedules/:id の本文を作る。URL（動画）は変えられない。
 * 変えた項目だけを送る（分単位の入力に丸めた値で、手を付けていない秒単位の値を上書きしないため）
 */
export function buildScheduleUpdate(
	form: NewRecordingForm,
	initial: NewRecordingForm,
	schedule: Pick<ScheduleResponse, 'scheduledAt'>,
	now: Date,
): { ok: true; body: UpdateScheduleRequest } | { ok: false; message: string } {
	const patch: Record<string, unknown> = {};
	let start = Date.parse(schedule.scheduledAt);
	if (form.scheduledAt !== initial.scheduledAt) {
		const scheduledAt = tokyoLocalToIso(form.scheduledAt);
		if (!scheduledAt) return { ok: false, message: '開始日時を入力してください' };
		start = Date.parse(scheduledAt);
		if (start <= now.getTime()) {
			return { ok: false, message: '開始日時には未来の日時を指定してください' };
		}
		patch.scheduledAt = scheduledAt;
	}
	const endChanged =
		form.endType !== initial.endType ||
		form.endAt !== initial.endAt ||
		form.durationMinutes !== initial.durationMinutes;
	// 開始日時を動かしたときは、終了日時がその後かを確かめ直す
	if (endChanged || (patch.scheduledAt && form.endType === 'end_at')) {
		const end = buildEndCondition(form, start);
		if (!end.ok) return end;
		if (endChanged) patch.endCondition = end.value;
	}
	for (const key of ['quality', 'liveFromStart', 'waitForLive', 'notificationEnabled'] as const) {
		if (form[key] !== initial[key]) patch[key] = form[key];
	}
	if (form.waitForLive !== initial.waitForLive || form.maxWaitMinutes !== initial.maxWaitMinutes) {
		const minutes = form.waitForLive ? parseMinutes(form.maxWaitMinutes) : null;
		if (minutes === 'invalid') {
			return { ok: false, message: '配信開始を待つ時間は 1〜1440 分で入力してください' };
		}
		// 空にしたら既定値に戻す（null で消す）
		patch.maxWaitSeconds = minutes === null ? null : minutes * 60;
	}
	if (Object.keys(patch).length === 0) return { ok: false, message: '変更された項目がありません' };
	const parsed = updateScheduleRequestSchema.safeParse(patch);
	return parsed.success
		? { ok: true, body: parsed.data }
		: { ok: false, message: '入力内容を確認してください' };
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

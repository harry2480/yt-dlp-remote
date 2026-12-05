import {
	type CreateRecordingRequest,
	type CreateScheduleRequest,
	createRecordingRequestSchema,
	createScheduleRequestSchema,
	type RecordingQuality,
} from '@app/shared';
import { tokyoLocalToIso } from '@/lib/datetime';

/**
 * 新規録画画面の入力から API のリクエストを組み立てる（要件定義 §12.4、FR-001〜FR-004）。
 * 即時録画・配信開始待機は POST /recordings、予約録画は POST /schedules に送る。
 */

export type RecordingMode = 'now' | 'wait' | 'schedule';
export type EndType = 'stream_end' | 'end_at' | 'duration' | 'manual';

export type NewRecordingForm = {
	url: string;
	mode: RecordingMode;
	/** 予約の開始日時（datetime-local、Asia/Tokyo） */
	scheduledAt: string;
	endType: EndType;
	/** 終了日時（datetime-local、Asia/Tokyo） */
	endAt: string;
	/** 録画時間（分） */
	durationMinutes: string;
	quality: RecordingQuality;
	liveFromStart: boolean;
	/** 予約録画で、開始時刻に配信が始まっていなければ待つか */
	waitForLive: boolean;
	/** 配信開始を待つ上限（分）。空なら既定値 */
	maxWaitMinutes: string;
	notificationEnabled: boolean;
};

export type BuiltRequest =
	| { ok: true; kind: 'recording'; body: CreateRecordingRequest }
	| { ok: true; kind: 'schedule'; body: CreateScheduleRequest }
	| { ok: false; message: string };

const MAX_MINUTES = 24 * 60;

function parseMinutes(value: string): number | null | 'invalid' {
	if (value.trim() === '') return null;
	const minutes = Number(value);
	if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) return 'invalid';
	return minutes;
}

function fail(message: string): BuiltRequest {
	return { ok: false, message };
}

export function buildRequest(form: NewRecordingForm, now: Date): BuiltRequest {
	const url = form.url.trim();
	if (url === '') return fail('YouTube の URL を入力してください');

	let scheduledAt: string | null = null;
	if (form.mode === 'schedule') {
		scheduledAt = tokyoLocalToIso(form.scheduledAt);
		if (!scheduledAt) return fail('開始日時を入力してください');
		if (Date.parse(scheduledAt) <= now.getTime())
			return fail('開始日時には未来の日時を指定してください');
	}

	let endCondition: CreateRecordingRequest['endCondition'];
	switch (form.endType) {
		case 'end_at': {
			const endAt = tokyoLocalToIso(form.endAt);
			if (!endAt) return fail('終了日時を入力してください');
			const start = scheduledAt ? Date.parse(scheduledAt) : now.getTime();
			if (Date.parse(endAt) <= start) return fail('終了日時は開始より後にしてください');
			endCondition = { type: 'end_at', endAt };
			break;
		}
		case 'duration': {
			const minutes = parseMinutes(form.durationMinutes);
			if (minutes === null || minutes === 'invalid') {
				return fail('録画時間は 1〜1440 分で入力してください');
			}
			endCondition = { type: 'duration', durationSeconds: minutes * 60 };
			break;
		}
		default:
			endCondition = { type: form.endType };
	}

	const waitForLive = form.mode === 'now' ? false : form.mode === 'wait' ? true : form.waitForLive;
	const maxWait = waitForLive ? parseMinutes(form.maxWaitMinutes) : null;
	if (maxWait === 'invalid') return fail('配信開始を待つ時間は 1〜1440 分で入力してください');

	const common = {
		url,
		quality: form.quality,
		liveFromStart: form.liveFromStart,
		waitForLive,
		...(maxWait ? { maxWaitSeconds: maxWait * 60 } : {}),
		endCondition,
		notificationEnabled: form.notificationEnabled,
	};
	if (scheduledAt) {
		const parsed = createScheduleRequestSchema.safeParse({ ...common, scheduledAt });
		return parsed.success
			? { ok: true, kind: 'schedule', body: parsed.data }
			: fail('入力内容を確認してください');
	}
	const parsed = createRecordingRequestSchema.safeParse(common);
	return parsed.success
		? { ok: true, kind: 'recording', body: parsed.data }
		: fail('入力内容を確認してください');
}

import { buildCanonicalWatchUrl } from '../recording/youtube-url';

/**
 * 通知の対象と文面（要件定義 §18.2）。events テーブルの記録から、通知するかどうかと文面を決める。
 * 純粋な関数にし、DB や送信から切り離してテストする。
 */

type NotificationKind =
	| 'schedule_created'
	| 'recording_started'
	| 'recording_completed'
	| 'recording_failed'
	| 'recording_interrupted'
	| 'recording_partial'
	| 'retry_exhausted'
	| 'storage_insufficient'
	| 'quality_fallback'
	| 'live_from_start_failed'
	| 'schedule_delayed'
	| 'schedule_missed';

/** 通知の判定に使う、events の 1 行と関連する録画・予約の情報 */
export type NotificationSource = {
	eventType: string;
	payload: string | null;
	recordingId: string | null;
	scheduleId: string | null;
	videoId: string | null;
	title: string | null;
	retryCount: number | null;
};

export type NotificationPolicy = {
	/** retry_max_attempts。録画が失敗で終わったとき、再試行をこの回数まで使い切っていれば「リトライ上限到達」 */
	retryMaxAttempts: number;
	/** 予約の開始がこれ以上遅れたら「予約開始遅延」として知らせる */
	scheduleDelayThresholdMs: number;
};

type Notification = {
	kind: NotificationKind;
	/** 重複を抑える単位。同じキーの通知は抑制の期間内に 1 回だけ送る */
	dedupeKey: string;
	message: string;
};

/** Discord のメッセージの上限（2000 文字）より短く切る */
const MAX_MESSAGE_LENGTH = 1_800;
const MAX_TITLE_LENGTH = 200;

function parsePayload(payload: string | null): Record<string, unknown> {
	if (!payload) return {};
	try {
		const value: unknown = JSON.parse(payload);
		return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** 文面に入れる文字列から、メンションや書式に使われる記号を無効にする */
function plain(text: string): string {
	return text
		.replace(/[\r\n]+/g, ' ')
		.replace(/@/g, '@​')
		.replace(/[`*_~|<>[\]]/g, (char) => `\\${char}`)
		.slice(0, MAX_TITLE_LENGTH);
}

function target(source: NotificationSource): string {
	const lines: string[] = [];
	if (source.title) lines.push(`タイトル: ${plain(source.title)}`);
	// 動画 ID は検証済みの値だけを DB に保存している。念のため形式を確かめてから URL にする
	if (source.videoId && /^[A-Za-z0-9_-]{11}$/.test(source.videoId)) {
		lines.push(`<${buildCanonicalWatchUrl(source.videoId)}>`);
	}
	return lines.join('\n');
}

function build(
	kind: NotificationKind,
	heading: string,
	source: NotificationSource,
	key: string,
	detail?: string,
): Notification {
	const body = [heading, detail, target(source)].filter((line) => line).join('\n');
	return {
		kind,
		dedupeKey: `${kind}:${key}`,
		message: body.slice(0, MAX_MESSAGE_LENGTH),
	};
}

function minutes(ms: number): number {
	return Math.round(ms / 60_000);
}

/** 通知する内容。通知しない記録なら null */
export function buildNotification(
	source: NotificationSource,
	policy: NotificationPolicy,
): Notification | null {
	const payload = parsePayload(source.payload);
	const recordingKey = source.recordingId ?? source.scheduleId ?? 'unknown';
	const scheduleKey = source.scheduleId ?? 'unknown';

	switch (source.eventType) {
		case 'schedule.created':
			return build('schedule_created', '📅 予約を登録しました', source, scheduleKey);
		case 'schedule.missed':
			return build(
				'schedule_missed',
				'⏰ 予約の実行期限を過ぎたため、録画しませんでした',
				source,
				scheduleKey,
			);
		case 'schedule.dispatched': {
			const delayMs = typeof payload.delayMs === 'number' ? payload.delayMs : 0;
			if (delayMs < policy.scheduleDelayThresholdMs) return null;
			return build(
				'schedule_delayed',
				`⏳ 予約の開始が約 ${minutes(delayMs)} 分遅れました`,
				source,
				scheduleKey,
			);
		}
		case 'recording.status_changed':
			if (payload.to !== 'recording') return null;
			return build('recording_started', '🔴 録画を開始しました', source, recordingKey);
		case 'recording.quality_fallback':
			return build(
				'quality_fallback',
				'⚠️ 指定した画質で録画できないため、別の画質で録画しています',
				source,
				recordingKey,
			);
		case 'recording.live_from_start_failed':
			return build(
				'live_from_start_failed',
				'⚠️ 配信開始時点からの録画ができませんでした（途中から録画しています）',
				source,
				recordingKey,
			);
		case 'recording.finished':
			return finished(source, payload, policy, recordingKey);
		case 'storage.insufficient':
			// 録画の受付ごとに記録されるため、録画ごとではなく全体で 1 つのキーにする
			return build(
				'storage_insufficient',
				'💾 保存先の空き容量が足りないため、録画を始められませんでした',
				source,
				'storage',
			);
		default:
			return null;
	}
}

function finished(
	source: NotificationSource,
	payload: Record<string, unknown>,
	policy: NotificationPolicy,
	key: string,
): Notification | null {
	switch (payload.status) {
		case 'completed':
			return build('recording_completed', '✅ 録画が完了しました', source, key);
		case 'partial':
			return build(
				'recording_partial',
				'🟡 録画が途中で終わりました（部分録画のファイルを保存しました）',
				source,
				key,
			);
		case 'interrupted':
			return build('recording_interrupted', '⏸️ 録画が中断されました', source, key);
		case 'missed':
			return build(
				'schedule_missed',
				'⏰ 配信の開始を待つ期限を過ぎたため、録画しませんでした',
				source,
				key,
			);
		case 'failed': {
			const reason =
				typeof payload.stopReason === 'string' && /^[a-z_]{1,40}$/.test(payload.stopReason)
					? `理由: ${payload.stopReason}`
					: undefined;
			if (policy.retryMaxAttempts > 0 && (source.retryCount ?? 0) >= policy.retryMaxAttempts) {
				return build(
					'retry_exhausted',
					`❌ 再試行の上限（${policy.retryMaxAttempts} 回）に達したため、録画に失敗しました`,
					source,
					key,
					reason,
				);
			}
			return build('recording_failed', '❌ 録画に失敗しました', source, key, reason);
		}
		default:
			return null;
	}
}

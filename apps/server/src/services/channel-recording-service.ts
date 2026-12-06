import { randomUUID } from 'node:crypto';
import { shouldCheckChannelNow } from '@app/shared';
import { and, eq, sql } from 'drizzle-orm';
import { type AppDatabase, isActiveVideoConflict } from '../database/client';
import { channels, events, recordings } from '../database/schema';
import type { LiveStream } from '../monitoring/channel-live-status';
import { matchesTitleFilter } from '../monitoring/title-filter';
import { buildCanonicalWatchUrl, isValidVideoId } from '../recording/youtube-url';
import { listRuleWindows } from './channel-rule-service';
import { parseKeywords } from './channel-service';

/**
 * チャンネル監視による自動録画の作成（要件定義 FR-014、§9.2）。
 * 録画ジョブを DB に作るだけで、録画の実行は録画ワーカーが通常の流れ（同時実行の上限など）で行う。
 * チャンネルの設定は作成のトランザクションの中で読み直し、確認の間に無効化・削除・変更されていても最新の設定で判断する。
 * 定期録画ルール（FR-015）も同じトランザクションの中で読み直し、作成する時刻で時間帯の中かを判定し直す
 * （確認の間に時間帯が終わった・ルールが変わった場合は作らない。録画中の録画は止めない）。
 */

type ServiceDeps = {
	db: AppDatabase;
	now?: () => Date;
	newId?: () => string;
};

type ChannelRecordingOptions = {
	/** 配信開始時点から録画するか（設定の default_live_from_start） */
	liveFromStart: boolean;
	/** 録画の通知を送るか */
	notificationEnabled: boolean;
};

type ChannelRecordingResult =
	| { ok: true; recordingId: string }
	| {
			ok: false;
			reason: /** チャンネルが削除・無効化された */
				| 'channel_unavailable'
				/** 定期録画ルールの時間帯の外（確認の間に時間帯が終わった・ルールが変わった） */
				| 'outside_window'
				/** タイトルの絞り込みで対象外 */
				| 'filtered'
				/** 同じ動画の録画が状態を問わず既にある（自動では録り直さない） */
				| 'already_recorded'
				/** 同じ動画の未実行の予約がある（予約の側で録画する） */
				| 'conflict';
	  };

/**
 * 同じ動画の録画の履歴を削除したことがあるか。
 * events に索引は無いが、event_type で絞ってから JSON を読むため、走査は events の件数に比例する 1 回の
 * 表スキャンで済む（配信を検知し、同じ動画の録画が残っていないときだけ実行する）
 */
function wasHistoryDeleted(db: Pick<AppDatabase, 'select'>, videoId: string): boolean {
	const row = db
		.select({ id: events.id })
		.from(events)
		.where(
			and(
				eq(events.eventType, 'recording.history_deleted'),
				// 壊れた JSON で json_extract が失敗しないよう、JSON として読めるものだけを調べる
				sql`(case when json_valid(${events.payload}) then json_extract(${events.payload}, '$.videoId') end) = ${videoId}`,
			),
		)
		.limit(1)
		.get();
	return row !== undefined;
}

export function createChannelRecording(
	deps: ServiceDeps,
	channelId: string,
	stream: LiveStream,
	options: ChannelRecordingOptions,
): ChannelRecordingResult {
	if (!isValidVideoId(stream.videoId)) throw new Error('動画 ID の形式が正しくありません');
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	try {
		return deps.db.transaction((tx): ChannelRecordingResult => {
			const channel = tx.select().from(channels).where(eq(channels.id, channelId)).get();
			if (!channel?.enabled) return { ok: false, reason: 'channel_unavailable' };
			if (!shouldCheckChannelNow(listRuleWindows(tx, channel.id), now)) {
				return { ok: false, reason: 'outside_window' };
			}
			const filter = {
				includeKeywords: parseKeywords(channel.includeKeywords),
				excludeKeywords: parseKeywords(channel.excludeKeywords),
			};
			if (!matchesTitleFilter(stream.title, filter)) return { ok: false, reason: 'filtered' };
			// 手動停止・失敗・取消・期限超過を含め、同じ動画の録画が 1 件でもあれば作らない（§9.11 の 409 とは別の判定）
			const existing = tx
				.select({ id: recordings.id })
				.from(recordings)
				.where(eq(recordings.videoId, stream.videoId))
				.limit(1)
				.get();
			if (existing) return { ok: false, reason: 'already_recorded' };
			// 録画の履歴を削除しても録り直さない。削除した録画の動画 ID は recording.history_deleted に残っている
			if (wasHistoryDeleted(tx, stream.videoId)) return { ok: false, reason: 'already_recorded' };

			const recordingId = newId();
			tx.insert(recordings)
				.values({
					id: recordingId,
					scheduleId: null,
					channelId: channel.id,
					videoId: stream.videoId,
					sourceUrl: buildCanonicalWatchUrl(stream.videoId),
					title: stream.title,
					channelName: stream.channelName ?? channel.name,
					status: 'queued',
					requestedQuality: channel.quality,
					liveFromStart: options.liveFromStart,
					// 配信中を検知してから作るため、配信開始を待たない
					waitForLive: false,
					maxWaitSeconds: null,
					endType: 'stream_end',
					endAt: null,
					durationSeconds: null,
					// 保存先は既定
					outputDirectory: null,
					notificationEnabled: options.notificationEnabled,
					requestedAt: now,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			tx.insert(events)
				.values({
					id: newId(),
					recordingId,
					eventType: 'recording.requested',
					severity: 'info',
					payload: JSON.stringify({
						videoId: stream.videoId,
						channelId: channel.id,
						source: 'channel_monitor',
					}),
					createdAt: now,
				})
				.run();
			return { ok: true, recordingId };
		});
	} catch (error) {
		if (isActiveVideoConflict(error)) return { ok: false, reason: 'conflict' };
		throw error;
	}
}

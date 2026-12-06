import type { ServerEvent } from '@app/shared';
import type { AppDatabase } from '../database/client';
import { type AppLogger, categoryLogger } from '../logging/logger';
import { createChannelRecording } from '../services/channel-recording-service';
import { listRuleWindows, listRuleWindowsByChannel } from '../services/channel-rule-service';
import { getChannel, listEnabledChannels, recordChannelCheck } from '../services/channel-service';
import type { ChannelLiveChecker } from './channel-checker';
import { describeCheckError, type LiveStream } from './channel-live-status';
import { isChannelCheckDue } from './check-interval';
import { shouldCheckChannelNow } from './rule-window';

/**
 * チャンネル監視（要件定義 FR-014）。
 * 有効なチャンネルを 1 件ずつ順に yt-dlp で確認し、公開で配信中のものを自動録画として録画ジョブにする。
 * - 確認の時期はチャンネルごとに DB の last_checked_at と consecutive_errors から決める（SQLite を正本にする）。
 *   メモリ上のタイマーは「確認の時期が来たチャンネルがあるか」を調べるきっかけにだけ使う
 * - エラーが続くチャンネルは間隔を延ばす（check-interval.ts）
 * - 有効な定期録画ルールを持つチャンネルは、どれかのルールの時間帯の中だけ確認する（FR-015、rule-window.ts）。
 *   時間帯が終わっても、作った録画は止めない（録画は配信終了まで続く）
 * - 作った録画ジョブは録画ワーカーが通常の流れで実行する
 * - この監視は、FR-003 の「独自ポーリングを行わない」（登録した配信の開始待ち）とは別の処理である
 */

type ChannelMonitorOptions = {
	db: AppDatabase;
	logger: AppLogger;
	checker: ChannelLiveChecker;
	/** 基本の確認間隔（channel_check_interval、既定 5 分） */
	baseIntervalMs: number;
	/** 確認の時期が来たチャンネルがあるかを調べる間隔（既定 30 秒） */
	pollIntervalMs?: number;
	/** 自動録画を配信開始時点から録画するか（設定の default_live_from_start） */
	liveFromStart: boolean;
	/** 自動録画の通知を送るか（既定 true） */
	notificationEnabled?: boolean;
	/** 録画ジョブを作ったことを録画ワーカーへ知らせる（ポーリングを待たずに着手させる） */
	onRecordingCreated?: (recordingId: string) => void;
	/** 録画の作成を SSE へ流す（§14） */
	publish?: (event: ServerEvent) => void;
	now?: () => Date;
	newId?: () => string;
};

export type ChannelMonitor = {
	start(): void;
	/** 確認の時期が来たチャンネルを 1 巡確かめる。確認中なら、その確認の終わりを待つ */
	runOnce(): Promise<void>;
	/** 監視を止める。実行中の確認プロセスを止め、終わるのを待つ */
	stop(): Promise<void>;
};

const DEFAULT_POLL_INTERVAL_MS = 30_000;

export function createChannelMonitor(options: ChannelMonitorOptions): ChannelMonitor {
	const { db, checker } = options;
	const logger = categoryLogger(options.logger, 'scheduler').child({
		component: 'channel-monitor',
	});
	const now = options.now ?? (() => new Date());
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const notificationEnabled = options.notificationEnabled ?? true;
	const abort = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> | undefined;
	let stopped = false;

	function publish(event: ServerEvent): void {
		try {
			options.publish?.(event);
		} catch (error) {
			logger.warn(
				{ err: error, errorCode: 'EVENT_PUBLISH_FAILED' },
				'イベントの通知に失敗しました',
			);
		}
	}

	async function checkChannel(channelId: string): Promise<void> {
		// 一巡の途中で無効化・削除されたチャンネルは確認しない（一覧を読んだ後の変更に追従する）
		const channel = getChannel({ db }, channelId);
		if (!channel?.enabled) return;
		// 一巡の途中で時間帯を外れた・ルールを変えたチャンネルも確認しない
		if (!shouldCheckChannelNow(listRuleWindows({ db }, channel.id), now())) return;
		const channelLogger = logger.child({
			channelId: channel.id,
			youtubeChannelId: channel.youtubeChannelId,
		});
		const result = await checker.check(channel.youtubeChannelId, abort.signal);
		// 停止の合図で打ち切った確認は、エラーとして数えない
		if (!result.ok && result.code === 'aborted') return;
		if (stopped) return;

		if (!result.ok) {
			const message = describeCheckError(result);
			recordChannelCheck({ db, now }, channel.id, { ok: false, error: message });
			channelLogger.warn(
				{ errorCode: 'CHANNEL_CHECK_FAILED', reason: result.code, detail: result.detail },
				'チャンネルの配信状態を確認できませんでした',
			);
			return;
		}
		if (!recordChannelCheck({ db, now }, channel.id, { ok: true })) return;
		if (result.streams.length === 0) {
			channelLogger.debug({ reason: result.reason }, '録画する配信はありませんでした');
			return;
		}
		for (const stream of result.streams) {
			createRecording(channel.id, stream, channelLogger);
		}
	}

	function createRecording(channelId: string, stream: LiveStream, channelLogger: AppLogger) {
		const created = createChannelRecording({ db, now, newId: options.newId }, channelId, stream, {
			liveFromStart: options.liveFromStart,
			notificationEnabled,
		});
		const videoId = stream.videoId;
		if (!created.ok) {
			// 同じ配信は確認のたびに見つかるため、録画しなかった理由は詳細なログにだけ残す
			channelLogger.debug({ videoId, reason: created.reason }, '配信を検知しましたが録画しません');
			return;
		}
		channelLogger.info(
			{ videoId, recordingId: created.recordingId },
			'配信中のライブを検知し、自動録画のジョブを作りました',
		);
		publish({
			type: 'recording.created',
			data: { recordingId: created.recordingId, status: 'queued' },
		});
		try {
			options.onRecordingCreated?.(created.recordingId);
		} catch (error) {
			channelLogger.warn(
				{ err: error, errorCode: 'WORKER_NOTIFY_FAILED' },
				'録画ワーカーへの通知に失敗しました',
			);
		}
	}

	async function sweep(): Promise<void> {
		let due: { id: string }[];
		try {
			const at = now();
			const rules = listRuleWindowsByChannel({ db });
			due = listEnabledChannels({ db }).filter(
				(channel) =>
					shouldCheckChannelNow(rules.get(channel.id) ?? [], at) &&
					isChannelCheckDue(channel, options.baseIntervalMs, at),
			);
		} catch (error) {
			logger.error(
				{ err: error, errorCode: 'CHANNEL_READ_FAILED' },
				'監視するチャンネルを読み出せませんでした',
			);
			return;
		}
		// 1 件ずつ順に確認する（同時に問い合わせない）
		for (const channel of due) {
			if (stopped) return;
			try {
				await checkChannel(channel.id);
			} catch (error) {
				logger.error(
					{ err: error, errorCode: 'CHANNEL_MONITOR_FAILED', channelId: channel.id },
					'チャンネルの監視でエラーが起きました',
				);
			}
		}
	}

	function runOnce(): Promise<void> {
		if (stopped) return Promise.resolve();
		running ??= sweep().finally(() => {
			running = undefined;
		});
		return running;
	}

	return {
		start() {
			if (timer || stopped) return;
			timer = setInterval(() => void runOnce(), pollIntervalMs);
			void runOnce();
		},
		runOnce,
		async stop() {
			stopped = true;
			if (timer) clearInterval(timer);
			timer = undefined;
			abort.abort();
			await running;
		},
	};
}

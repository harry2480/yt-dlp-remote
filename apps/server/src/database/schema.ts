import {
	ACTIVE_RECORDING_STATUSES,
	RECORDING_QUALITIES,
	RECORDING_STATUSES,
	SCHEDULE_STATUSES,
	STOP_REASONS,
} from '@app/shared';
import { type SQL, sql } from 'drizzle-orm';
import {
	type AnySQLiteColumn,
	check,
	index,
	integer,
	type SQLiteColumn,
	sqliteTable,
	text,
	uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/**
 * SQLite スキーマ（要件定義 §9）。
 * 日時はすべて UTC の UNIX ミリ秒（integer）で保存し、表示時に Asia/Tokyo へ変換する（§6.5）。
 *
 * 注意：
 * - drizzle-kit が列変更のためにテーブルを作り直すと、そのテーブルのトリガー（0001_active_video_guard）も消える。
 *   recordings / schedules を作り直すマイグレーションの後は、同じマイグレーションでトリガーを作り直すこと。
 * - ACTIVE_RECORDING_STATUSES を変えた場合も、トリガーを新しいマイグレーションで作り直すこと。
 */

function quoteList(values: readonly string[]) {
	return sql.raw(values.map((v) => `'${v}'`).join(', '));
}

/** 部分インデックス用。テーブル名付きで列を参照する */
function inList(column: SQLiteColumn, values: readonly string[]): SQL {
	return sql`${column} in (${quoteList(values)})`;
}

/**
 * CHECK 制約用。テーブルを作り直すマイグレーション（__new_xxx へのコピー）で壊れないよう、
 * テーブル名を付けずに列を参照する。
 */
function checkIn(column: SQLiteColumn, values: readonly string[]): SQL {
	return sql`${sql.identifier(column.name)} in (${quoteList(values)})`;
}

function col(column: SQLiteColumn): SQL {
	return sql`${sql.identifier(column.name)}`;
}

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' });
const flag = (name: string) => integer(name, { mode: 'boolean' });

/** 録画終了条件の種類（FR-004） */
export const END_CONDITION_TYPES = ['stream_end', 'end_at', 'duration', 'manual'] as const;
export type EndConditionType = (typeof END_CONDITION_TYPES)[number];

/** 予約（§9.1） */
export const schedules = sqliteTable(
	'schedules',
	{
		id: text('id').primaryKey(),
		videoId: text('video_id').notNull(),
		sourceUrl: text('source_url').notNull(),
		scheduledAt: timestamp('scheduled_at').notNull(),
		triggerType: text('trigger_type').notNull(),
		endType: text('end_type', { enum: END_CONDITION_TYPES }).notNull(),
		endAt: timestamp('end_at'),
		durationSeconds: integer('duration_seconds'),
		waitForLive: flag('wait_for_live').notNull(),
		maxWaitSeconds: integer('max_wait_seconds'),
		liveFromStart: flag('live_from_start').notNull(),
		quality: text('quality', { enum: RECORDING_QUALITIES }).notNull(),
		outputDirectory: text('output_directory'),
		notificationEnabled: flag('notification_enabled').notNull(),
		status: text('status', { enum: SCHEDULE_STATUSES }).notNull(),
		createdAt: timestamp('created_at').notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(t) => [
		check('schedules_status_check', checkIn(t.status, SCHEDULE_STATUSES)),
		check('schedules_quality_check', checkIn(t.quality, RECORDING_QUALITIES)),
		check('schedules_end_type_check', checkIn(t.endType, END_CONDITION_TYPES)),
		index('schedules_status_scheduled_at_idx').on(t.status, t.scheduledAt),
		// 同一動画 ID の未実行予約は 1 件まで（§9.11）
		uniqueIndex('schedules_active_video_id_uq').on(t.videoId).where(sql`${t.status} = 'scheduled'`),
	],
);

/** 録画ジョブ（§9.2）。即時録画の実行条件も保持するため、§9.2 の主なカラムに終了条件などを加える */
export const recordings = sqliteTable(
	'recordings',
	{
		id: text('id').primaryKey(),
		// 予約は物理削除せず cancelled にする前提。予約由来の録画と即時録画を区別できなくなるため削除を拒否する（§9.2）
		scheduleId: text('schedule_id').references(() => schedules.id, { onDelete: 'restrict' }),
		/**
		 * チャンネル監視による自動録画の監視元（FR-014、§9.2）。手動の録画と予約由来の録画は NULL。
		 * チャンネルを削除しても録画の履歴は残すため、削除時は NULL にする
		 */
		channelId: text('channel_id').references((): AnySQLiteColumn => channels.id, {
			onDelete: 'set null',
		}),
		videoId: text('video_id').notNull(),
		sourceUrl: text('source_url').notNull(),
		title: text('title'),
		channelName: text('channel_name'),
		thumbnailUrl: text('thumbnail_url'),
		status: text('status', { enum: RECORDING_STATUSES }).notNull(),
		requestedQuality: text('requested_quality', { enum: RECORDING_QUALITIES }).notNull(),
		actualQuality: text('actual_quality'),
		liveFromStart: flag('live_from_start').notNull(),
		waitForLive: flag('wait_for_live').notNull(),
		maxWaitSeconds: integer('max_wait_seconds'),
		endType: text('end_type', { enum: END_CONDITION_TYPES }).notNull(),
		endAt: timestamp('end_at'),
		durationSeconds: integer('duration_seconds'),
		outputDirectory: text('output_directory'),
		notificationEnabled: flag('notification_enabled').notNull(),
		stopReason: text('stop_reason', { enum: STOP_REASONS }),
		stopRequestedAt: timestamp('stop_requested_at'),
		requestedAt: timestamp('requested_at').notNull(),
		startedAt: timestamp('started_at'),
		finishedAt: timestamp('finished_at'),
		retryCount: integer('retry_count').notNull().default(0),
		errorCode: text('error_code'),
		errorMessage: text('error_message'),
		/** 保護。付けた録画は自動削除の対象外にする（§8.5、§9.2） */
		protected: flag('protected').notNull().default(false),
		createdAt: timestamp('created_at').notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(t) => [
		check('recordings_status_check', checkIn(t.status, RECORDING_STATUSES)),
		check('recordings_quality_check', checkIn(t.requestedQuality, RECORDING_QUALITIES)),
		check('recordings_end_type_check', checkIn(t.endType, END_CONDITION_TYPES)),
		check(
			'recordings_stop_reason_check',
			sql`${col(t.stopReason)} is null or ${checkIn(t.stopReason, STOP_REASONS)}`,
		),
		check('recordings_retry_count_check', sql`${col(t.retryCount)} >= 0`),
		// 同一予約に対する録画ジョブは 1 件まで（§9.11）
		uniqueIndex('recordings_schedule_id_uq').on(t.scheduleId),
		// 同一動画 ID の未終了ジョブは 1 件まで（§9.11）。
		// ステータス一覧を変える場合は 0001_active_video_guard のトリガーも作り直すこと
		uniqueIndex('recordings_active_video_id_uq')
			.on(t.videoId)
			.where(inList(t.status, ACTIVE_RECORDING_STATUSES)),
		index('recordings_status_idx').on(t.status),
		index('recordings_created_at_idx').on(t.createdAt),
		// 自動録画の重複判定（同じ動画の録画が 1 件でもあるか）と、チャンネル削除時の外部キーの処理に使う
		index('recordings_video_id_idx').on(t.videoId),
		index('recordings_channel_id_idx').on(t.channelId),
	],
);

/** 録画試行（§9.3） */
export const recordingAttempts = sqliteTable(
	'recording_attempts',
	{
		id: text('id').primaryKey(),
		recordingId: text('recording_id')
			.notNull()
			.references(() => recordings.id, { onDelete: 'cascade' }),
		attemptNumber: integer('attempt_number').notNull(),
		processId: integer('process_id'),
		processGroupId: integer('process_group_id'),
		/** PID の再利用を見分けるためのプロセス開始時刻（§7.2） */
		processStartedAt: timestamp('process_started_at'),
		startedAt: timestamp('started_at'),
		finishedAt: timestamp('finished_at'),
		exitCode: integer('exit_code'),
		exitSignal: text('exit_signal'),
		status: text('status').notNull(),
		errorMessage: text('error_message'),
	},
	(t) => [
		uniqueIndex('recording_attempts_number_uq').on(t.recordingId, t.attemptNumber),
		check('recording_attempts_number_check', sql`${col(t.attemptNumber)} >= 1`),
	],
);

/** 録画ファイル（§9.4） */
export const recordingFiles = sqliteTable(
	'recording_files',
	{
		id: text('id').primaryKey(),
		// 履歴の削除で動画ファイルの追跡を失わないよう、ファイル行が残る録画は削除を拒否する（§11.3、§15.7）。
		// 履歴の削除方式（論理削除など）は #32 で決める
		recordingId: text('recording_id')
			.notNull()
			.references(() => recordings.id, { onDelete: 'restrict' }),
		attemptId: text('attempt_id').references(() => recordingAttempts.id, { onDelete: 'set null' }),
		filePath: text('file_path').notNull(),
		fileType: text('file_type').notNull(),
		containerFormat: text('container_format'),
		videoCodec: text('video_codec'),
		audioCodec: text('audio_codec'),
		fileSize: integer('file_size'),
		durationSeconds: integer('duration_seconds'),
		verificationStatus: text('verification_status').notNull(),
		availabilityStatus: text('availability_status').notNull(),
		createdAt: timestamp('created_at').notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(t) => [
		uniqueIndex('recording_files_path_uq').on(t.filePath),
		index('recording_files_recording_id_idx').on(t.recordingId),
	],
);

/** システム設定（§9.5）。機密情報そのものは保存しない */
export const settings = sqliteTable('settings', {
	key: text('key').primaryKey(),
	value: text('value').notNull(),
	updatedAt: timestamp('updated_at').notNull(),
});

/** 認証セッション（§9.6）。トークンはハッシュのみ保存する */
export const sessions = sqliteTable(
	'sessions',
	{
		id: text('id').primaryKey(),
		tokenHash: text('token_hash').notNull(),
		createdAt: timestamp('created_at').notNull(),
		expiresAt: timestamp('expires_at').notNull(),
		lastUsedAt: timestamp('last_used_at'),
		revokedAt: timestamp('revoked_at'),
	},
	(t) => [uniqueIndex('sessions_token_hash_uq').on(t.tokenHash)],
);

/** API トークン（§9.7）。トークンはハッシュのみ保存する */
export const apiTokens = sqliteTable(
	'api_tokens',
	{
		id: text('id').primaryKey(),
		name: text('name').notNull(),
		tokenHash: text('token_hash').notNull(),
		/** スコープの JSON 配列 */
		scopes: text('scopes').notNull(),
		createdAt: timestamp('created_at').notNull(),
		lastUsedAt: timestamp('last_used_at'),
		expiresAt: timestamp('expires_at'),
		revokedAt: timestamp('revoked_at'),
	},
	(t) => [uniqueIndex('api_tokens_token_hash_uq').on(t.tokenHash)],
);

/** 状態変更・障害履歴（§9.8） */
export const events = sqliteTable(
	'events',
	{
		id: text('id').primaryKey(),
		recordingId: text('recording_id').references(() => recordings.id, { onDelete: 'set null' }),
		// 予約は物理削除せず cancelled にする前提。予約由来の録画と即時録画を区別できなくなるため削除を拒否する（§9.2）
		scheduleId: text('schedule_id').references(() => schedules.id, { onDelete: 'restrict' }),
		eventType: text('event_type').notNull(),
		severity: text('severity').notNull(),
		/** JSON 文字列 */
		payload: text('payload'),
		createdAt: timestamp('created_at').notNull(),
	},
	(t) => [
		index('events_recording_id_idx').on(t.recordingId),
		index('events_created_at_idx').on(t.createdAt),
	],
);

/** 通知送信キュー（§9.9） */
export const notificationOutbox = sqliteTable(
	'notification_outbox',
	{
		id: text('id').primaryKey(),
		eventId: text('event_id')
			.notNull()
			.references(() => events.id, { onDelete: 'cascade' }),
		destination: text('destination').notNull(),
		status: text('status').notNull(),
		attemptCount: integer('attempt_count').notNull().default(0),
		nextRetryAt: timestamp('next_retry_at'),
		sentAt: timestamp('sent_at'),
		lastError: text('last_error'),
	},
	(t) => [
		uniqueIndex('notification_outbox_event_destination_uq').on(t.eventId, t.destination),
		index('notification_outbox_status_next_retry_idx').on(t.status, t.nextRetryAt),
	],
);

/**
 * 監視するチャンネル（§9.10、FR-014）。
 * キーワードは文字列の JSON 配列で保存する。監視の状態（last_checked_at など）は監視の処理が更新する
 */
export const channels = sqliteTable(
	'channels',
	{
		id: text('id').primaryKey(),
		/** YouTube のチャンネル ID（UC で始まる 24 文字）。内部の id と区別するためこの名前にする */
		youtubeChannelId: text('youtube_channel_id').notNull(),
		name: text('name').notNull(),
		enabled: flag('enabled').notNull(),
		quality: text('quality', { enum: RECORDING_QUALITIES }).notNull(),
		/** 含むキーワード（文字列の JSON 配列） */
		includeKeywords: text('include_keywords').notNull().default('[]'),
		/** 除外キーワード（文字列の JSON 配列） */
		excludeKeywords: text('exclude_keywords').notNull().default('[]'),
		lastCheckedAt: timestamp('last_checked_at'),
		lastError: text('last_error'),
		/** 連続したエラーの回数。監視間隔を延ばすのに使う */
		consecutiveErrors: integer('consecutive_errors').notNull().default(0),
		createdAt: timestamp('created_at').notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(t) => [
		uniqueIndex('channels_youtube_channel_id_uq').on(t.youtubeChannelId),
		check('channels_quality_check', checkIn(t.quality, RECORDING_QUALITIES)),
		check('channels_consecutive_errors_check', sql`${col(t.consecutiveErrors)} >= 0`),
		check('channels_include_keywords_check', sql`json_valid(${col(t.includeKeywords)})`),
		check('channels_exclude_keywords_check', sql`json_valid(${col(t.excludeKeywords)})`),
	],
);

/**
 * 定期録画ルール（§9.10.1、FR-015）。チャンネルを監視する時間帯を表す。1 つのチャンネルに複数付けられる。
 * 時刻と日付は Asia/Tokyo の文字列で保存する（壁時計の時刻のため UTC に変換しない。夏時間は無い）。
 * チャンネルを削除するとルールも削除する（ON DELETE CASCADE）
 */
export const channelRules = sqliteTable(
	'channel_rules',
	{
		id: text('id').primaryKey(),
		channelId: text('channel_id')
			.notNull()
			.references(() => channels.id, { onDelete: 'cascade' }),
		/** 曜日（0 = 日曜 〜 6 = 土曜）の JSON 配列。すべての曜日なら毎日 */
		daysOfWeek: text('days_of_week').notNull(),
		/** 開始時刻（Asia/Tokyo の HH:mm） */
		startTime: text('start_time').notNull(),
		durationMinutes: integer('duration_minutes').notNull(),
		/** 有効期限（Asia/Tokyo の日付 YYYY-MM-DD。その日の終わりまで有効）。NULL なら無期限 */
		validUntil: text('valid_until'),
		enabled: flag('enabled').notNull(),
		createdAt: timestamp('created_at').notNull(),
		updatedAt: timestamp('updated_at').notNull(),
	},
	(t) => [
		index('channel_rules_channel_id_idx').on(t.channelId),
		check('channel_rules_days_of_week_check', sql`json_valid(${col(t.daysOfWeek)})`),
		check('channel_rules_start_time_check', sql`${col(t.startTime)} glob '[0-2][0-9]:[0-5][0-9]'`),
		check('channel_rules_duration_check', sql`${col(t.durationMinutes)} between 1 and 1440`),
		check(
			'channel_rules_valid_until_check',
			sql`${col(t.validUntil)} is null or ${col(t.validUntil)} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`,
		),
	],
);

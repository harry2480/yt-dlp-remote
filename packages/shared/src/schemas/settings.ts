import { z } from 'zod';
import { RECORDING_QUALITIES } from '../constants/recording';

/**
 * システム設定（要件定義 §19）。
 * 時間は秒（日・時間単位のものは名前のとおり）、容量はバイトで表す。
 */

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;

/** スリープ防止のモード（§16.2）。録画中のみ／予約・録画中／常時／しない */
export const SLEEP_PREVENTION_MODES = [
	'recording_only',
	'scheduled_or_recording',
	'always',
	'never',
] as const;

/** チャンネルの確認間隔の下限（秒、FR-014・§19） */
const CHANNEL_CHECK_INTERVAL_MIN = 3 * MINUTE;

function seconds(min: number, max: number) {
	return z.number().int().min(min).max(max);
}

/** IANA のタイムゾーン名を正規の表記（例: asia/tokyo → Asia/Tokyo）にする。名前でなければ null */
function canonicalTimeZone(value: string): string | null {
	// +09:00 のようなオフセット表記は、夏時間などを扱えないため受け付けない
	if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) return null;
	try {
		return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
	} catch {
		return null;
	}
}

/** Web UI（API）から変更できる設定 */
const editableSettingsShape = {
	timezone: z
		.string()
		.min(1)
		.max(64)
		.transform((value, ctx) => {
			const canonical = canonicalTimeZone(value);
			if (canonical === null) {
				ctx.addIssue({ code: 'custom', message: 'タイムゾーン名が正しくありません' });
				return z.NEVER;
			}
			return canonical;
		}),
	default_quality: z.enum(RECORDING_QUALITIES),
	default_live_from_start: z.boolean(),
	default_wait_for_live: z.boolean(),
	/** 既定の終了条件。日時・時間の指定は録画ごとに決めるため、既定にできるのはこの 2 つ */
	default_end_condition: z.enum(['stream_end', 'manual']),
	max_concurrent_recordings: z.number().int().min(1).max(10),
	max_concurrent_waiting_jobs: z.number().int().min(1).max(20),
	/** 秒（既定 24 時間） */
	max_recording_duration: seconds(MINUTE, DAY),
	/** 秒（既定 2 時間） */
	max_live_wait: seconds(0, DAY),
	/** 秒（既定 1 秒） */
	scheduler_interval: seconds(1, MINUTE),
	/** 秒（既定 30 分） */
	missed_schedule_grace: seconds(0, DAY),
	retry_max_attempts: z.number().int().min(0).max(10),
	/** 秒（既定 10 秒） */
	retry_initial_delay: seconds(1, HOUR),
	/** 秒（既定 120 秒） */
	retry_max_delay: seconds(1, DAY),
	/** バイト（既定 10GB） */
	minimum_free_disk: z
		.number()
		.int()
		.min(1 * GB)
		.max(10_000 * GB),
	/** 秒（既定 10 秒） */
	storage_check_interval: seconds(1, HOUR),
	/** 秒（既定 30 秒） */
	graceful_stop_timeout: seconds(1, 10 * MINUTE),
	/** 秒（既定 1 秒） */
	progress_update_interval: seconds(1, MINUTE),
	/** 秒（既定 15 秒） */
	sse_heartbeat_interval: seconds(5, 5 * MINUTE),
	/** 日（既定 14 日） */
	log_retention: z.number().int().min(1).max(365),
	/** 時間（既定 24 時間） */
	db_backup_interval: z
		.number()
		.int()
		.min(1)
		.max(24 * 7),
	/** 日（既定 7 日） */
	db_backup_retention: z.number().int().min(1).max(365),
	/** 録画ファイルの自動削除（§8.5。既定 false） */
	auto_delete_recordings: z.boolean(),
	/**
	 * 日（既定 30 日）。録画の終了日時から数える（§8.5）。
	 * 範囲は要件定義に無いため、1 日〜3650 日（約 10 年）とする
	 */
	auto_delete_retention_days: z.number().int().min(1).max(3650),
	/**
	 * 秒（既定 5 分、下限 3 分。FR-014）。
	 * エラーが続くチャンネルの間隔は 60 分まで延ばすため、基本の間隔も 60 分までとする
	 */
	channel_check_interval: seconds(CHANNEL_CHECK_INTERVAL_MIN, HOUR),
	prevent_sleep_on_ac: z.enum(SLEEP_PREVENTION_MODES),
	prevent_sleep_on_battery: z.boolean(),
	discord_notification: z.boolean(),
	automatic_dependency_update: z.boolean(),
	/** 日（既定 30 日） */
	session_expiration: z.number().int().min(1).max(365),
};

/**
 * Web UI（API）から変更できない設定（§19「安全上変更すべきでないネットワーク設定」）。
 * 保存先の許可ルートも変更できない（§15.7。設定項目としては持たず、ローカルの管理操作で変える）
 */
export const READ_ONLY_SETTING_KEYS = ['server_host', 'server_port'] as const;

export type EditableSettings = {
	[K in keyof typeof editableSettingsShape]: z.infer<(typeof editableSettingsShape)[K]>;
};

export type Settings = EditableSettings & { server_host: string; server_port: number };

export const DEFAULT_SETTINGS: Settings = {
	timezone: 'Asia/Tokyo',
	server_host: '127.0.0.1',
	server_port: 3000,
	default_quality: '1080p',
	default_live_from_start: true,
	default_wait_for_live: true,
	default_end_condition: 'stream_end',
	max_concurrent_recordings: 3,
	max_concurrent_waiting_jobs: 5,
	max_recording_duration: DAY,
	max_live_wait: 2 * HOUR,
	scheduler_interval: 1,
	missed_schedule_grace: 30 * MINUTE,
	retry_max_attempts: 3,
	retry_initial_delay: 10,
	retry_max_delay: 120,
	minimum_free_disk: 10 * GB,
	storage_check_interval: 10,
	graceful_stop_timeout: 30,
	progress_update_interval: 1,
	sse_heartbeat_interval: 15,
	log_retention: 14,
	db_backup_interval: 24,
	db_backup_retention: 7,
	auto_delete_recordings: false,
	auto_delete_retention_days: 30,
	channel_check_interval: 5 * MINUTE,
	prevent_sleep_on_ac: 'always',
	prevent_sleep_on_battery: false,
	discord_notification: false,
	automatic_dependency_update: false,
	session_expiration: 30,
};

/** 保存値 1 件の検証（DB から読んだ値が壊れていないかを確かめる） */
export const editableSettingSchemas = editableSettingsShape;

/**
 * PATCH /api/v1/settings のリクエスト。変更する項目だけを送る。
 * 変更できない項目や未知の項目は受け付けない
 */
export const updateSettingsRequestSchema = z
	.object(editableSettingsShape)
	.partial()
	.strict()
	.refine((value) => Object.keys(value).length > 0, '変更する設定がありません');

export type UpdateSettingsRequest = z.infer<typeof updateSettingsRequestSchema>;

/** GET・PATCH /api/v1/settings の応答 */
export type SettingsResponse = {
	settings: Settings;
	/** 変更できない設定の名前 */
	readOnly: (typeof READ_ONLY_SETTING_KEYS)[number][];
};

import pino, { type DestinationStream, type Logger } from 'pino';
import { maskString, maskValue, REDACTED } from './mask';

/**
 * 構造化ログ（要件定義 §23.1、§23.2）。
 * 出力は 1 行 1 JSON。タイムスタンプは UTC の ISO 8601。
 */

/** ログ分類（§23.1） */
export const LOG_CATEGORIES = [
	'app',
	'access',
	'recording',
	'scheduler',
	'recovery',
	'security',
	'notification',
] as const;
type LogCategory = (typeof LOG_CATEGORIES)[number];

/** 各ログに付ける関連 ID。キー名を揃えて検索しやすくする */
type LogContext = {
	requestId?: string;
	recordingId?: string;
	scheduleId?: string;
	errorCode?: string;
};

export type AppLogger = Logger;

type LoggerOptions = {
	level?: pino.LevelWithSilent;
	/** 既定は標準出力。テストやファイル出力で差し替える */
	destination?: DestinationStream;
};

/**
 * 子ロガーの固定値（child の bindings）は formatters.log を通らないため、
 * 代表的な機密キーを redact でも置換する。ログごとの値は formatters.log で深く置換する。
 */
const SECRET_BINDING_KEYS = [
	'password',
	'token',
	'sessionToken',
	'apiToken',
	'tokenHash',
	'webhookUrl',
	'cookie',
	'authorization',
	'secret',
];

export function createLogger(options: LoggerOptions = {}): AppLogger {
	return pino(
		{
			level: options.level ?? 'info',
			base: undefined,
			timestamp: pino.stdTimeFunctions.isoTime,
			messageKey: 'msg',
			redact: { paths: SECRET_BINDING_KEYS, censor: REDACTED },
			formatters: {
				level: (label) => ({ level: label }),
				log: (object) => maskValue(object) as Record<string, unknown>,
			},
			hooks: {
				// メッセージ文字列に混ざった機密情報も置換する
				logMethod(args, method) {
					const masked = args.map((arg) => (typeof arg === 'string' ? maskString(arg) : arg));
					return method.apply(this, masked as Parameters<typeof method>);
				},
			},
		},
		options.destination,
	);
}

/** 分類付きの子ロガーを作る */
export function categoryLogger(
	root: AppLogger,
	category: LogCategory,
	context: LogContext = {},
): AppLogger {
	return root.child({ category, ...context });
}

/** 関連 ID を追加した子ロガーを作る */
export function withContext(logger: AppLogger, context: LogContext): AppLogger {
	return logger.child(context);
}

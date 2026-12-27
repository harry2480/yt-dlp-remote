/**
 * ログに出してはいけない機密情報のマスキング（要件定義 §15.8、§23.2）。
 * キー名による置換と、文字列中のパターンによる置換の両方を行う。
 */

export const REDACTED = '[REDACTED]';

/** 比較用にキー名を正規化する（小文字化し、区切り文字を除く） */
function normalizeKey(key: string): string {
	return key.toLowerCase().replace(/[-_\s]/g, '');
}

const SECRET_KEYS = new Set([
	'password',
	'passwd',
	'secret',
	'token',
	'authorization',
	'proxyauthorization',
	'cookie',
	'setcookie',
	'webhook',
	'webhookurl',
	'apikey',
	'xapikey',
	'credential',
	'credentials',
	'session',
	'sid',
	'cookies',
	'pass',
	'pwd',
]);

/** 末尾がこれらで終わるキー（sessionToken、apiToken、tokenHash、currentPassword など）も機密として扱う */
const SECRET_SUFFIXES = [
	'password',
	'webhook',
	'token',
	'secret',
	'tokenhash',
	'webhookurl',
	'cookie',
	'apikey',
];

export function isSecretKey(key: string): boolean {
	const normalized = normalizeKey(key);
	return (
		SECRET_KEYS.has(normalized) || SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
	);
}

/**
 * 文字列中の機密情報のパターン。出力済みの JSON 1 行にもかけるため、
 * 置換範囲に `"` と `\\` を含めず、JSON の構造を壊さないようにする。
 */
const STRING_PATTERNS: readonly [RegExp, string][] = [
	// Discord Webhook URL（/api/webhooks/ と、バージョン付きの /api/v10/webhooks/ など）
	[
		/https?:\/\/(?:[a-z0-9-]+\.)?(?:discord|discordapp)\.com\/api\/(?:v\d+\/)?webhooks\/[^\s"'<>\\]+/gi,
		REDACTED,
	],
	// このアプリの API トークン（livekeeper_ で始まる平文）
	[/(?<![A-Za-z0-9_-])livekeeper_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, REDACTED],
	// URL の userinfo（https://user:pass@host）
	[/(\/\/)[^/\s:@"\\]+:[^@\s"\\]+@/g, `$1${REDACTED}@`],
	// 認証ヘッダーの値
	// 普通の英文（Basic settings など）と区別するため、数字・大文字・記号を含む 8 文字以上の値に限る
	[
		/\b(Bearer|Basic)\s+(?=[A-Za-z0-9._~+/=-]{8,})[A-Za-z0-9._~+/=-]?(?=[A-Za-z0-9._~+/=-]*[0-9A-Z=+/._~-])[A-Za-z0-9._~+/=-]+/g,
		`$1 ${REDACTED}`,
	],
	[/\b((?:proxy-)?authorization)\s*:\s*[^\r\n"\\]+/gi, `$1: ${REDACTED}`],
	// Cookie ヘッダー
	[/\b((?:set-)?cookie)\s*:\s*[^\r\n"\\]+/gi, `$1: ${REDACTED}`],
	// URL のクエリや key=value 形式の機密値（api_token、session_token なども含む）
	[
		/\b([a-z_]*(?:password|passwd|token|api_?key|session|secret|sid))=([^&\s"';\\]+)/gi,
		`$1=${REDACTED}`,
	],
	// JSON 文字列中の機密値（レスポンス本文などをそのままログに出した場合）
	[
		/"([a-z_]*(?:password|token|secret|cookie|authorization|api_?key|webhook_?url))"\s*:\s*"[^"]*"/gi,
		`"$1":"${REDACTED}"`,
	],
];

export function maskString(value: string): string {
	let masked = value;
	for (const [pattern, replacement] of STRING_PATTERNS) {
		masked = masked.replace(pattern, replacement);
	}
	return masked;
}

/** 出力済みの JSON 1 行を解析し、キーと値の両方をマスキングし直す */
export function maskLogLine(line: string): string {
	const trimmed = line.endsWith('\n') ? line.slice(0, -1) : line;
	try {
		return `${JSON.stringify(maskValue(JSON.parse(trimmed)))}\n`;
	} catch {
		return `${maskString(trimmed)}\n`;
	}
}

const MAX_DEPTH = 8;

/** オブジェクトを複製しながら機密情報を置換する。元のオブジェクトは変更しない */
export function maskValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
	if (typeof value === 'string') {
		return maskString(value);
	}
	if (value === null || typeof value !== 'object') {
		return value;
	}
	if (depth >= MAX_DEPTH) {
		return '[Truncated]';
	}
	if (seen.has(value)) {
		return '[Circular]';
	}
	seen.add(value);

	if (Array.isArray(value)) {
		return value.map((item) => maskValue(item, depth + 1, seen));
	}
	if (value instanceof Error) {
		return {
			type: value.name,
			message: maskString(value.message),
			stack: value.stack ? maskString(value.stack) : undefined,
			...(value.cause !== undefined ? { cause: maskValue(value.cause, depth + 1, seen) } : {}),
			...(maskValue({ ...value }, depth + 1, seen) as object),
		};
	}
	if (value instanceof Date) {
		return value;
	}
	if (value instanceof URL) {
		return maskString(value.toString());
	}

	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		// 真偽値や数値（hasPassword、tokenCount など）は機密ではないためそのまま残す
		const secret =
			isSecretKey(key) && (typeof item === 'string' || (item !== null && typeof item === 'object'));
		result[key] = secret ? REDACTED : maskValue(item, depth + 1, seen);
	}
	return result;
}

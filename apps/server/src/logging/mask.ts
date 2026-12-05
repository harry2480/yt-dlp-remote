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
	'credentials',
]);

/** 末尾がこれらで終わるキー（sessionToken、apiToken、tokenHash、currentPassword など）も機密として扱う */
const SECRET_SUFFIXES = [
	'password',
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

const STRING_PATTERNS: readonly [RegExp, string][] = [
	// Discord Webhook URL
	[
		/https?:\/\/(?:[a-z0-9-]+\.)?(?:discord|discordapp)\.com\/api\/webhooks\/[^\s"'<>]+/gi,
		REDACTED,
	],
	// 認証ヘッダーの値
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
	// URL のクエリや key=value 形式の機密値
	[
		/\b(password|passwd|token|access_token|api_?key|session|secret)=([^&\s"';]+)/gi,
		`$1=${REDACTED}`,
	],
];

export function maskString(value: string): string {
	let masked = value;
	for (const [pattern, replacement] of STRING_PATTERNS) {
		masked = masked.replace(pattern, replacement);
	}
	return masked;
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
			...(maskValue({ ...value }, depth + 1, seen) as object),
		};
	}
	if (value instanceof Date) {
		return value;
	}

	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		result[key] = isSecretKey(key) ? REDACTED : maskValue(item, depth + 1, seen);
	}
	return result;
}

/**
 * Discord Webhook への送信（要件定義 §18.1）。
 * - 送り先は Discord の Webhook URL の形式に限る（任意の URL へは送らない、CLAUDE.md）
 * - リダイレクトはたどらない。メンションは無効にする
 * - 結果はステータスと再送までの待ち時間だけを返す。URL や応答本文はログに出さない（§15.8）
 */

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type SendResult =
	| { ok: true }
	| {
			ok: false;
			/** 再送しても成功しない（Webhook が削除された・URL が正しくないなど） */
			permanent: boolean;
			/** レート制限で待つべき時間 */
			retryAfterMs?: number;
			/** ログに残せる短い理由（URL・本文を含めない） */
			code: string;
	  };

export type DiscordClient = { send(webhookUrl: string, content: string): Promise<SendResult> };

const DISCORD_HOSTS = new Set([
	'discord.com',
	'discordapp.com',
	'canary.discord.com',
	'ptb.discord.com',
]);

const SEND_TIMEOUT_MS = 10_000;

/** Discord の Webhook URL か。形式が違えば送らない */
export function isDiscordWebhookUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	return (
		url.protocol === 'https:' &&
		url.port === '' &&
		url.username === '' &&
		url.password === '' &&
		DISCORD_HOSTS.has(url.hostname) &&
		/^\/api\/webhooks\/\d{1,30}\/[A-Za-z0-9_-]{1,200}$/.test(url.pathname)
	);
}

/** レート制限の応答から待ち時間を読む（本文の retry_after 秒、または Retry-After ヘッダー） */
async function retryAfterOf(res: Response): Promise<number> {
	try {
		const body = (await res.json()) as { retry_after?: unknown };
		if (typeof body.retry_after === 'number' && body.retry_after >= 0) {
			return Math.ceil(body.retry_after * 1_000);
		}
	} catch {
		// 本文が無い・JSON でない
	}
	const header = Number(res.headers.get('Retry-After'));
	return Number.isFinite(header) && header >= 0 ? Math.ceil(header * 1_000) : 5_000;
}

export function createDiscordClient(fetchImpl: Fetch = fetch): DiscordClient {
	return {
		async send(webhookUrl, content) {
			if (!isDiscordWebhookUrl(webhookUrl)) {
				return { ok: false, permanent: true, code: 'WEBHOOK_URL_INVALID' };
			}
			let res: Response;
			try {
				res = await fetchImpl(webhookUrl, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					// @everyone などのメンションを無効にする
					body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
					redirect: 'error',
					signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
				});
			} catch {
				return { ok: false, permanent: false, code: 'NETWORK_ERROR' };
			}
			if (res.ok) {
				await res.body?.cancel().catch(() => undefined);
				return { ok: true };
			}
			if (res.status === 429) {
				return {
					ok: false,
					permanent: false,
					retryAfterMs: await retryAfterOf(res),
					code: 'HTTP_429',
				};
			}
			await res.body?.cancel().catch(() => undefined);
			// 4xx（429 以外）は送り直しても成功しない。5xx は一時的な障害として送り直す
			return {
				ok: false,
				permanent: res.status >= 400 && res.status < 500,
				code: `HTTP_${res.status}`,
			};
		},
	};
}

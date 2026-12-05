import { describe, expect, it } from 'vitest';
import { createDiscordClient, isDiscordWebhookUrl } from './discord-client';

const URL_OK = 'https://discord.com/api/webhooks/123456/abcDEF-xyz_789';

function fakeFetch(response: Response, calls: { url: string; init: RequestInit }[] = []) {
	return async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return response;
	};
}

describe('Discord への送信', () => {
	it('Discord の Webhook URL の形式だけを受け付ける', () => {
		expect(isDiscordWebhookUrl(URL_OK)).toBe(true);
		expect(isDiscordWebhookUrl('https://discordapp.com/api/webhooks/1/x')).toBe(true);
		for (const url of [
			'http://discord.com/api/webhooks/1/x',
			'https://discord.com.evil.example/api/webhooks/1/x',
			'https://evil.example/api/webhooks/1/x',
			'https://discord.com:8443/api/webhooks/1/x',
			'https://user:pass@discord.com/api/webhooks/1/x',
			'https://discord.com/api/users/1',
			'壊れた URL',
		]) {
			expect([url, isDiscordWebhookUrl(url)]).toEqual([url, false]);
		}
	});

	it('形式の違う URL には送らない', async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const client = createDiscordClient(fakeFetch(new Response(null, { status: 204 }), calls));
		expect(await client.send('https://evil.example/hook', 'x')).toMatchObject({
			ok: false,
			permanent: true,
		});
		expect(calls).toHaveLength(0);
	});

	it('メンションを無効にし、リダイレクトをたどらずに送る', async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const client = createDiscordClient(fakeFetch(new Response(null, { status: 204 }), calls));
		expect(await client.send(URL_OK, 'こんにちは')).toEqual({ ok: true });
		expect(calls[0]?.init.redirect).toBe('error');
		expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
			content: 'こんにちは',
			allowed_mentions: { parse: [] },
		});
	});

	it('レート制限は待ち時間を返し、4xx は送り直さず、5xx と通信の失敗は送り直す', async () => {
		const limited = createDiscordClient(
			fakeFetch(new Response(JSON.stringify({ retry_after: 1.5 }), { status: 429 })),
		);
		expect(await limited.send(URL_OK, 'x')).toEqual({
			ok: false,
			permanent: false,
			retryAfterMs: 1_500,
			code: 'HTTP_429',
		});
		expect(
			await createDiscordClient(fakeFetch(new Response(null, { status: 404 }))).send(URL_OK, 'x'),
		).toMatchObject({ ok: false, permanent: true, code: 'HTTP_404' });
		expect(
			await createDiscordClient(fakeFetch(new Response(null, { status: 502 }))).send(URL_OK, 'x'),
		).toMatchObject({ ok: false, permanent: false, code: 'HTTP_502' });
		const broken = createDiscordClient(async () => {
			throw new Error(`connect failed ${URL_OK}`);
		});
		expect(await broken.send(URL_OK, 'x')).toEqual({
			ok: false,
			permanent: false,
			code: 'NETWORK_ERROR',
		});
	});
});

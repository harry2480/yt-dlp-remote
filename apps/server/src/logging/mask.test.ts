import { describe, expect, it } from 'vitest';
import { isSecretKey, maskString, maskValue, REDACTED } from './mask';

describe('isSecretKey', () => {
	it.each([
		'password',
		'currentPassword',
		'sessionToken',
		'session_token',
		'apiToken',
		'token',
		'tokenHash',
		'webhookUrl',
		'discord_webhook_url',
		'cookie',
		'Cookie',
		'set-cookie',
		'authorization',
		'Authorization',
		'x-api-key',
		'secret',
		'session',
		'sid',
		'cookies',
		'credential',
		'pwd',
		'discordWebhook',
	])('%s は機密として扱う', (key) => {
		expect(isSecretKey(key)).toBe(true);
	});

	it.each([
		'recordingId',
		'scheduleId',
		'requestId',
		'sessionExpiration',
		'path',
		'status',
		'videoId',
	])('%s は機密として扱わない', (key) => {
		expect(isSecretKey(key)).toBe(false);
	});
});

describe('maskString', () => {
	it('Discord Webhook URL を置換する', () => {
		const url = 'https://discord.com/api/webhooks/123456/abcDEF-xyz_789';
		expect(maskString(`送信失敗: ${url} へ接続できません`)).toBe(
			`送信失敗: ${REDACTED} へ接続できません`,
		);
		expect(maskString('https://canary.discordapp.com/api/webhooks/1/x')).toBe(REDACTED);
	});

	it('バージョン付きのパスの Discord Webhook URL も置換する', () => {
		for (const url of [
			'https://discord.com/api/v10/webhooks/123456/abcDEF-xyz_789',
			'https://discord.com/api/v9/webhooks/1/secret?wait=true',
			'https://ptb.discordapp.com/api/v6/webhooks/1/secret',
		]) {
			expect(maskString(`送信失敗: ${url} へ接続できません`)).toBe(
				`送信失敗: ${REDACTED} へ接続できません`,
			);
		}
		// Webhook 以外の Discord の API は対象にしない
		expect(maskString('https://discord.com/api/v10/channels/1')).toBe(
			'https://discord.com/api/v10/channels/1',
		);
	});

	it('このアプリの API トークンの平文を置換する', () => {
		const token = `livekeeper_${'A'.repeat(43)}`;
		expect(maskString(`漏れたトークン ${token} です`)).toBe(`漏れたトークン ${REDACTED} です`);
	});

	it('認証ヘッダーの値を置換する', () => {
		expect(maskString('Authorization: Bearer abc.def-ghi')).toBe(`Authorization: ${REDACTED}`);
		expect(maskString('token Bearer abc.def-ghi')).toBe(`token Bearer ${REDACTED}`);
		expect(maskString('Basic dXNlcjpwYXNz')).toBe(`Basic ${REDACTED}`);
		expect(maskString('authorization: token-value')).toBe(`authorization: ${REDACTED}`);
	});

	it('普通の英文は認証ヘッダーとみなさない', () => {
		expect(maskString('Basic settings updated')).toBe('Basic settings updated');
	});

	it('Cookie ヘッダー・userinfo・JSON 文字列の機密値を置換する', () => {
		expect(maskString('Cookie: sid=COOKIEVAL; other=1')).toBe(`Cookie: ${REDACTED}`);
		expect(maskString('https://user:PASS@example.com/x')).toBe(`https://${REDACTED}@example.com/x`);
		expect(maskString('{"password":"x","name":"ok"}')).toBe(
			`{"password":"${REDACTED}","name":"ok"}`,
		);
	});

	it('クエリ文字列の機密値を置換する', () => {
		expect(maskString('/api/v1/x?token=abc123&page=2')).toBe(`/api/v1/x?token=${REDACTED}&page=2`);
		expect(maskString('password=hunter2')).toBe(`password=${REDACTED}`);
		expect(maskString('?api_token=AAA&session_token=BBB')).toBe(
			`?api_token=${REDACTED}&session_token=${REDACTED}`,
		);
	});

	it('機密情報を含まない文字列は変えない', () => {
		expect(maskString('録画を開始しました: dQw4w9WgXcQ')).toBe('録画を開始しました: dQw4w9WgXcQ');
	});
});

describe('maskValue', () => {
	it('入れ子のオブジェクトと配列のキーを置換し、元の値は変えない', () => {
		const input = {
			headers: { authorization: 'Bearer x', cookie: 'sid=1', accept: 'application/json' },
			items: [{ apiToken: 't1' }, { name: 'ok' }],
			recordingId: 'rec-1',
		};
		expect(maskValue(input)).toEqual({
			headers: { authorization: REDACTED, cookie: REDACTED, accept: 'application/json' },
			items: [{ apiToken: REDACTED }, { name: 'ok' }],
			recordingId: 'rec-1',
		});
		expect(input.headers.authorization).toBe('Bearer x');
	});

	it('Error のメッセージとスタックも置換する', () => {
		const error = new Error('POST https://discord.com/api/webhooks/1/secret failed');
		const masked = maskValue(error) as { type: string; message: string; stack: string };
		expect(masked.type).toBe('Error');
		expect(masked.message).toBe(`POST ${REDACTED} failed`);
		expect(masked.stack).not.toContain('webhooks/1/secret');
	});

	it('真偽値・数値のフラグは残す', () => {
		expect(maskValue({ hasPassword: true, tokenCount: 3 })).toEqual({
			hasPassword: true,
			tokenCount: 3,
		});
	});

	it('循環参照で無限に再帰しない', () => {
		const a: Record<string, unknown> = { name: 'a' };
		a.self = a;
		expect(maskValue(a)).toEqual({ name: 'a', self: '[Circular]' });
	});
});

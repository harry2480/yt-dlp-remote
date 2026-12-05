import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../logging/logger';
import { createMemoryStream } from '../logging/test-stream';
import { errorHandler } from './error-handler';
import { REQUEST_ID_HEADER, type RequestIdVariables, requestIdMiddleware } from './request-id';

function createApp() {
	const { stream, lines } = createMemoryStream();
	const app = new Hono<{ Variables: RequestIdVariables }>();
	app.use(requestIdMiddleware(createLogger({ destination: stream })));
	app.onError(errorHandler);
	app.get('/raw', () => new Response('ok'));
	app.get('/boom', () => {
		throw new Error('failed: https://discord.com/api/webhooks/1/SECRET');
	});
	app.get('/ping', (c) => {
		c.get('logger').info({ recordingId: 'rec-1' }, 'handled');
		return c.json({ requestId: c.get('requestId') });
	});
	return { app, lines };
}

describe('requestIdMiddleware', () => {
	it('リクエスト ID を発行してレスポンスヘッダーとログに付ける', async () => {
		const { app, lines } = createApp();
		const res = await app.request('/ping?token=abc');
		const requestId = res.headers.get(REQUEST_ID_HEADER);
		expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
		expect(await res.json()).toEqual({ requestId });

		const [handled, access] = lines();
		expect(handled).toMatchObject({
			requestId,
			category: 'app',
			recordingId: 'rec-1',
			msg: 'handled',
		});
		expect(access).toMatchObject({
			requestId,
			category: 'access',
			method: 'GET',
			path: '/ping',
			status: 200,
		});
		expect(JSON.stringify(lines())).not.toContain('abc');
	});

	it('安全な形式の X-Request-Id は引き継ぐ', async () => {
		const { app } = createApp();
		const res = await app.request('/ping', { headers: { [REQUEST_ID_HEADER]: 'client-req_1.2' } });
		expect(res.headers.get(REQUEST_ID_HEADER)).toBe('client-req_1.2');
	});

	it('不正な形式の X-Request-Id は使わない', async () => {
		const { app } = createApp();
		const invalid = 'bad id;{"x":1}';
		const res = await app.request('/ping', { headers: { [REQUEST_ID_HEADER]: invalid } });
		// 生成された ID（UUID）は 16 進数なので、"bad" のような部分文字列では判定しない
		const requestId = res.headers.get(REQUEST_ID_HEADER);
		expect(requestId).not.toBe(invalid);
		expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
	});

	it('Response を直接返すハンドラーでもリクエスト ID を付ける', async () => {
		const { app } = createApp();
		const res = await app.request('/raw');
		expect(res.headers.get(REQUEST_ID_HEADER)).toMatch(/^[0-9a-f-]{36}$/);
	});

	it('例外はマスキングして記録し、内部情報を返さない', async () => {
		const { app, lines } = createApp();
		const res = await app.request('/boom');
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({
			error: { code: 'INTERNAL_ERROR', message: '内部エラーが発生しました' },
		});
		const output = JSON.stringify(lines());
		expect(output).not.toContain('SECRET');
		expect(lines()).toContainEqual(
			expect.objectContaining({ level: 'error', errorCode: 'INTERNAL_ERROR' }),
		);
		expect(lines().at(-1)).toMatchObject({ category: 'access', status: 500 });
	});

	it('存在しないパスでもアクセスログを出す', async () => {
		const { app, lines } = createApp();
		await app.request('/missing');
		expect(lines().at(-1)).toMatchObject({ category: 'access', status: 404 });
	});
});

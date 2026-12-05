import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../logging/logger';
import { createMemoryStream } from '../logging/test-stream';
import { REQUEST_ID_HEADER, type RequestIdVariables, requestIdMiddleware } from './request-id';

function createApp() {
	const { stream, lines } = createMemoryStream();
	const app = new Hono<{ Variables: RequestIdVariables }>();
	app.use(requestIdMiddleware(createLogger({ destination: stream })));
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
		expect(handled).toMatchObject({ requestId, recordingId: 'rec-1', msg: 'handled' });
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
		const res = await app.request('/ping', { headers: { [REQUEST_ID_HEADER]: 'bad id;{"x":1}' } });
		expect(res.headers.get(REQUEST_ID_HEADER)).not.toContain('bad');
	});

	it('存在しないパスでもアクセスログを出す', async () => {
		const { app, lines } = createApp();
		await app.request('/missing');
		expect(lines().at(-1)).toMatchObject({ category: 'access', status: 404 });
	});
});

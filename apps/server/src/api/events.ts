import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { EventBus } from '../events/event-bus';
import { errorResponse } from './errors';

/**
 * SSE（GET /api/v1/events、要件定義 §14、api.md §6）。
 * 接続直後に system.status を送り、以降はイベントと定期的なハートビートを送る。
 * 接続が切れても録画には影響しない（購読をやめるだけ）。
 */
type EventRouteDeps = {
	bus: EventBus;
	/** ハートビートの間隔（sse_heartbeat_interval、既定 15 秒） */
	heartbeatIntervalMs?: number;
	/** 同時接続数の上限。購読者ごとのメモリを抑える */
	maxConnections?: number;
	now?: () => Date;
};

/** 書き込みが追いつかない接続で、未送信のまま溜めてよいイベントの数。超えたら接続を閉じる */
const MAX_PENDING_WRITES = 100;

export function createEventRoutes(deps: EventRouteDeps) {
	const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? 15_000;
	const maxConnections = deps.maxConnections ?? 20;
	const now = deps.now ?? (() => new Date());
	const app = new Hono();

	app.get('/', (c) => {
		if (deps.bus.subscriberCount() >= maxConnections) {
			return errorResponse(c, 503, 'TOO_MANY_CONNECTIONS', '同時接続数の上限に達しています');
		}
		c.header('Cache-Control', 'no-store');
		return streamSSE(c, async (stream) => {
			let pending = 0;
			let closed = false;
			const write = (event: string, data: unknown) => {
				if (closed) return;
				if (pending >= MAX_PENDING_WRITES) {
					close();
					return;
				}
				pending += 1;
				stream
					.writeSSE({ event, data: JSON.stringify(data) })
					.catch(() => close())
					.finally(() => {
						pending -= 1;
					});
			};
			const unsubscribe = deps.bus.subscribe((event) => write(event.type, event.data));
			const heartbeat = setInterval(
				() => write('heartbeat', { serverTime: now().toISOString() }),
				heartbeatIntervalMs,
			);
			let resolveClosed: () => void = () => undefined;
			const finished = new Promise<void>((resolve) => {
				resolveClosed = resolve;
			});
			function close() {
				if (closed) return;
				closed = true;
				clearInterval(heartbeat);
				unsubscribe();
				resolveClosed();
			}
			stream.onAbort(close);
			write('system.status', { serverTime: now().toISOString() });
			await finished;
		});
	});

	return app;
}

import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { findValidSession } from '../auth/session';
import type { AppDatabase } from '../database/client';
import type { EventBus } from '../events/event-bus';
import { SESSION_COOKIE_NAME } from '../middleware/require-session';
import { errorResponse } from './errors';

/**
 * SSE（GET /api/v1/events、要件定義 §14、api.md §6）。
 * 接続直後に system.status を送り、以降はイベントと定期的なハートビートを送る。
 * 接続が切れても録画には影響しない（購読をやめるだけ）。
 */
type EventRouteDeps = {
	db: AppDatabase;
	bus: EventBus;
	/** ハートビートの間隔（sse_heartbeat_interval、既定 15 秒） */
	heartbeatIntervalMs?: number;
	/** 同時接続数の上限。接続ごとのメモリを抑える */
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
	let connections = 0;

	app.get('/', (c) => {
		if (connections >= maxConnections) {
			return errorResponse(c, 503, 'TOO_MANY_CONNECTIONS', '同時接続数の上限に達しています');
		}
		// 認証はアプリ全体のミドルウェアで済んでいる。ここでは接続中の失効を確かめるために控える
		const token = getCookie(c, SESSION_COOKIE_NAME, 'host') ?? '';
		// リバースプロキシにバッファさせない（Content-Type・Cache-Control は streamSSE が付ける）
		c.header('X-Accel-Buffering', 'no');
		connections += 1;
		return streamSSE(c, async (stream) => {
			let pending = 0;
			let closed = false;
			let resolveFinished: () => void = () => undefined;
			const finished = new Promise<void>((resolve) => {
				resolveFinished = resolve;
			});

			function close(options: { abort?: boolean } = {}) {
				if (closed) return;
				closed = true;
				clearInterval(heartbeat);
				unsubscribe();
				connections -= 1;
				// 詰まった接続は、書き込みを待たずに中断する（close は書き込みの完了を待ってしまう）
				if (options.abort) stream.abort();
				resolveFinished();
			}

			// Hono の writeSSE は書き込みの失敗を投げないため、失敗は onAbort と未送信数で検知する
			function write(event: string, data: unknown) {
				if (closed) return;
				if (pending >= MAX_PENDING_WRITES) {
					close({ abort: true });
					return;
				}
				pending += 1;
				void stream.writeSSE({ event, data: JSON.stringify(data) }).finally(() => {
					pending -= 1;
				});
			}

			const unsubscribe = deps.bus.subscribe((event) => write(event.type, event.data));
			const heartbeat = setInterval(() => {
				// ログアウトや期限切れで失効したセッションには配信を続けない
				if (!findValidSession(deps.db, token)) {
					close({ abort: true });
					return;
				}
				write('heartbeat', { serverTime: now().toISOString() });
			}, heartbeatIntervalMs);
			stream.onAbort(() => close());
			write('system.status', { serverTime: now().toISOString() });
			await finished;
		});
	});

	return app;
}

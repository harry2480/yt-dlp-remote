import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { createSession, revokeSession } from '../../../src/auth/session';
import { recordings } from '../../../src/database/schema';
import { createEventBus, type EventBus } from '../../../src/events/event-bus';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

type SseMessage = { event: string; data: unknown };

/** SSE の応答本文を読み、受け取ったメッセージを溜める */
function readSse(body: ReadableStream<Uint8Array>) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const messages: SseMessage[] = [];
	let buffer = '';
	let done = false;
	void (async () => {
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buffer += decoder.decode(chunk.value, { stream: true });
				let index = buffer.indexOf('\n\n');
				while (index !== -1) {
					const frame = buffer.slice(0, index);
					buffer = buffer.slice(index + 2);
					const event = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
					const data = /^data: (.*)$/m.exec(frame)?.[1];
					messages.push({ event, data: data ? JSON.parse(data) : null });
					index = buffer.indexOf('\n\n');
				}
			}
		} catch {
			// 切断した
		} finally {
			done = true;
		}
	})();
	return {
		messages,
		isDone: () => done,
		close: () => reader.cancel(),
		waitFor: (event: string, timeoutMs = 3_000) =>
			waitFor(
				() => messages.find((m) => m.event === event),
				(m) => m !== undefined,
				timeoutMs,
			),
	};
}

describe('SSE（GET /api/v1/events）', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let bus: EventBus;
	let worker: RecordingWorker | undefined;
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream });

	beforeEach(() => {
		t = createTempDatabase();
		bus = createEventBus();
	});

	afterEach(async () => {
		await worker?.shutdown();
		worker = undefined;
		t.dispose();
	});

	function setup(options: { withWorker?: boolean; heartbeatMs?: number } = {}) {
		if (options.withWorker) {
			worker = createRecordingWorker({
				db: t.db,
				engine: createMockEngine('long'),
				logger,
				storageRoot: t.dir,
				pollIntervalMs: 50,
				gracefulStopTimeoutMs: 5_000,
				retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 },
				publish: bus.publish,
				progressIntervalMs: 200,
			});
		}
		return createApp({
			db: t.db,
			logger,
			eventBus: bus,
			sseHeartbeatIntervalMs: options.heartbeatMs,
			onRecordingQueued: () => worker?.tick(),
			onRecordingStopRequested: (id) => void worker?.requestStop(id),
		});
	}

	async function connect(app: ReturnType<typeof setup>) {
		const res = await app.request('/api/v1/events', { headers: authenticatedHeaders(t.db) });
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toContain('text/event-stream');
		if (!res.body) throw new Error('本文がありません');
		return readSse(res.body);
	}

	function post(app: ReturnType<typeof setup>, path: string, body: unknown) {
		return app.request(`/api/v1${path}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
			body: JSON.stringify(body),
		});
	}

	it('セッションなしでは接続できない', async () => {
		const app = setup();
		const res = await app.request('/api/v1/events');
		expect(res.status).toBe(401);
		expect(bus.subscriberCount()).toBe(0);
	});

	it('接続直後に system.status を送り、録画と予約の変化を配信する', async () => {
		const app = setup();
		const sse = await connect(app);
		await sse.waitFor('system.status');
		const created = (await (
			await post(app, '/recordings', { url: 'https://youtu.be/dQw4w9WgXcQ' })
		).json()) as { id: string };
		expect(await sse.waitFor('recording.created')).toEqual({
			event: 'recording.created',
			data: { recordingId: created.id, status: 'queued' },
		});
		await post(app, `/recordings/${created.id}/stop`, {});
		expect((await sse.waitFor('recording.completed'))?.data).toEqual({
			recordingId: created.id,
			status: 'cancelled',
		});
		const schedule = (await (
			await post(app, '/schedules', {
				url: 'https://youtu.be/aaaaaaaaaaa',
				scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
			})
		).json()) as { id: string };
		expect((await sse.waitFor('schedule.created'))?.data).toEqual({
			scheduleId: schedule.id,
			status: 'scheduled',
		});
		await sse.close();
	});

	it('定期的にハートビートを送る', async () => {
		const app = setup({ heartbeatMs: 50 });
		const sse = await connect(app);
		await waitFor(
			() => sse.messages.filter((m) => m.event === 'heartbeat').length,
			(count) => count >= 2,
		);
		await sse.close();
	});

	it('録画ワーカーの状態の変化と、間引いた進捗を配信する', async () => {
		const app = setup({ withWorker: true });
		const sse = await connect(app);
		const { id } = (await (
			await post(app, '/recordings', { url: 'https://youtu.be/dQw4w9WgXcQ', waitForLive: false })
		).json()) as { id: string };
		expect((await sse.waitFor('recording.started'))?.data).toEqual({
			recordingId: id,
			status: 'recording',
		});
		// 模擬録画エンジンは 20ms ごとに進捗を出すが、通知は 200ms に 1 回までに間引く
		const received: number[] = [];
		bus.subscribe((event) => {
			if (event.type === 'recording.progress') received.push(performance.now());
		});
		await waitFor(
			() => received.length,
			(count) => count >= 3,
		);
		for (let i = 1; i < received.length; i += 1) {
			// タイマーの誤差を見込んで、間隔が大きく縮んでいないことを確かめる
			expect((received[i] ?? 0) - (received[i - 1] ?? 0)).toBeGreaterThanOrEqual(180);
		}
		// 保存先のパスを含む出力行（Destination）は通知しない
		const progress = sse.messages.filter((m) => m.event === 'recording.progress');
		expect(progress.length).toBeGreaterThanOrEqual(1);
		for (const message of progress) {
			expect(JSON.stringify(message.data)).not.toContain(t.dir);
			// 模擬エンジンは --progress-template を受け取ると構造化した進捗行を出す（§7.4）
			expect((message.data as { message: string }).message).toMatch(
				/^[\d.]+ KiB · [\d.]+ KiB\/s · 断片 \d+\/\?$/,
			);
		}
		await sse.close();
	});

	it('SSE を切断しても録画を止めない', async () => {
		const app = setup({ withWorker: true });
		const sse = await connect(app);
		const { id } = (await (
			await post(app, '/recordings', { url: 'https://youtu.be/dQw4w9WgXcQ', waitForLive: false })
		).json()) as { id: string };
		await sse.waitFor('recording.started');
		await sse.close();
		await waitFor(
			() => bus.subscriberCount(),
			(count) => count === 0,
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(t.db.select().from(recordings).where(eq(recordings.id, id)).get()?.status).toBe(
			'recording',
		);
	});

	it('接続中にセッションが失効したら、配信をやめて切断する', async () => {
		const app = setup({ heartbeatMs: 50 });
		const { token } = createSession(t.db);
		const res = await app.request('/api/v1/events', {
			headers: { Cookie: `__Host-livekeeper_session=${token}` },
		});
		expect(res.status).toBe(200);
		if (!res.body) throw new Error('本文がありません');
		const sse = readSse(res.body);
		await sse.waitFor('heartbeat');
		revokeSession(t.db, token);
		await waitFor(
			() => bus.subscriberCount(),
			(count) => count === 0,
		);
		bus.publish({ type: 'system.status', data: { serverTime: 'after-revoke' } });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(sse.messages.some((m) => JSON.stringify(m.data).includes('after-revoke'))).toBe(false);
	});

	it('同時接続数の上限を超えた接続は 503 を返す', async () => {
		const app = setup();
		const connections = [];
		for (let i = 0; i < 20; i += 1) connections.push(await connect(app));
		const res = await app.request('/api/v1/events', { headers: authenticatedHeaders(t.db) });
		expect(res.status).toBe(503);
		await Promise.all(connections.map((c) => c.close()));
		// 切断した分の枠は空く
		await waitFor(
			() => bus.subscriberCount(),
			(count) => count === 0,
		);
		const again = await app.request('/api/v1/events', { headers: authenticatedHeaders(t.db) });
		expect(again.status).toBe(200);
		await again.body?.cancel();
	});
});

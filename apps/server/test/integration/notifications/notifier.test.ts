import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { events, notificationOutbox, recordings, settings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import type { DiscordClient, SendResult } from '../../../src/notifications/discord-client';
import { createNotifier } from '../../../src/notifications/notifier';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { authenticatedHeaders } from '../../helpers/auth';
import { createMockEngine, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const WEBHOOK = 'https://discord.com/api/webhooks/123/SECRETWEBHOOKTOKEN';

describe('Discord 通知（Outbox）', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let log: ReturnType<typeof createMemoryStream>;
	let clock: Date;
	let sent: string[];
	let results: SendResult[];
	let worker: RecordingWorker | undefined;

	beforeEach(() => {
		t = createTempDatabase();
		log = createMemoryStream();
		clock = new Date('2026-12-05T10:00:00Z');
		sent = [];
		results = [];
	});

	afterEach(async () => {
		await worker?.shutdown();
		worker = undefined;
		t.dispose();
	});

	function enable(value = true) {
		t.db
			.insert(settings)
			.values({ key: 'discord_notification', value: JSON.stringify(value), updatedAt: clock })
			.onConflictDoUpdate({
				target: settings.key,
				set: { value: JSON.stringify(value), updatedAt: clock },
			})
			.run();
	}

	const client: DiscordClient = {
		async send(_url, content) {
			sent.push(content);
			return results.shift() ?? { ok: true };
		},
	};

	function notifier(overrides: Partial<Parameters<typeof createNotifier>[0]> = {}) {
		return createNotifier({
			db: t.db,
			logger: createLogger({ destination: log.stream }),
			client,
			readWebhookUrl: async () => WEBHOOK,
			now: () => clock,
			minSendIntervalMs: 0,
			initialRetryDelayMs: 1_000,
			...overrides,
		});
	}

	function addRecording(id = randomUUID(), notificationEnabled = true) {
		t.db
			.insert(recordings)
			.values({
				id,
				videoId: 'dQw4w9WgXcQ',
				sourceUrl: 'https://youtu.be/dQw4w9WgXcQ',
				title: 'テスト配信',
				status: 'completed',
				requestedQuality: '1080p',
				notificationEnabled,
				liveFromStart: true,
				waitForLive: false,
				endType: 'stream_end',
				requestedAt: clock,
				createdAt: clock,
				updatedAt: clock,
			})
			.run();
		return id;
	}

	function addEvent(eventType: string, payload: unknown, recordingId: string | null = null) {
		const id = randomUUID();
		t.db
			.insert(events)
			.values({
				id,
				recordingId,
				eventType,
				severity: 'info',
				payload: JSON.stringify(payload),
				createdAt: clock,
			})
			.run();
		return id;
	}

	function outbox() {
		return t.db.select().from(notificationOutbox).all();
	}

	it('記録を Outbox に積んで送り、同じ記録は二度送らない', async () => {
		enable();
		const recordingId = addRecording();
		addEvent('recording.finished', { status: 'completed' }, recordingId);
		addEvent('settings.updated', { keys: ['x'] });
		const n = notifier();
		await n.tick();
		await n.tick();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain('録画が完了しました');
		expect(sent[0]).toContain('テスト配信');
		const rows = outbox();
		expect(rows.filter((row) => row.status === 'sent')).toHaveLength(1);
		expect(rows.find((row) => row.status === 'sent')?.sentAt).toEqual(clock);
	});

	it('同じ内容の通知は抑制の期間内に 1 回だけ送る', async () => {
		enable();
		addEvent('storage.insufficient', { freeBytes: 1 });
		addEvent('storage.insufficient', { freeBytes: 1 });
		const n = notifier();
		await n.tick();
		expect(sent).toHaveLength(1);
		expect(
			outbox()
				.map((row) => row.status)
				.sort(),
		).toEqual(['sent', 'suppressed']);

		// 抑制の期間（10 分）を過ぎれば、また送る
		clock = new Date(clock.getTime() + 11 * 60_000);
		addEvent('storage.insufficient', { freeBytes: 1 });
		await n.tick();
		expect(sent).toHaveLength(2);
	});

	it('送れなければ間隔を空けて送り直し、上限に達したら打ち切る', async () => {
		enable();
		addEvent('recording.finished', { status: 'failed' }, addRecording());
		results = [
			{ ok: false, permanent: false, code: 'HTTP_502' },
			{ ok: false, permanent: false, code: 'NETWORK_ERROR' },
		];
		const n = notifier({ maxAttempts: 3 });
		await n.tick();
		expect(outbox()[0]).toMatchObject({
			status: 'pending',
			attemptCount: 1,
			lastError: 'HTTP_502',
		});
		// 待ち時間（1 秒）が過ぎるまでは送らない
		await n.tick();
		expect(sent).toHaveLength(1);
		clock = new Date(clock.getTime() + 1_000);
		await n.tick();
		expect(outbox()[0]).toMatchObject({ status: 'pending', attemptCount: 2 });
		clock = new Date(clock.getTime() + 2_000);
		await n.tick();
		expect(outbox()[0]).toMatchObject({ status: 'sent', attemptCount: 3, lastError: null });

		addEvent('recording.finished', { status: 'failed' }, addRecording());
		results = [{ ok: false, permanent: true, code: 'HTTP_404' }];
		await n.tick();
		expect(outbox().find((row) => row.lastError === 'HTTP_404')?.status).toBe('failed');
	});

	it('レート制限（429）では回数に数えず、指示された時間だけ送信を止める', async () => {
		enable();
		addEvent('recording.finished', { status: 'completed' }, addRecording());
		addEvent('recording.finished', { status: 'partial' }, addRecording());
		results = [{ ok: false, permanent: false, retryAfterMs: 5_000, code: 'HTTP_429' }];
		const n = notifier();
		await n.tick();
		expect(sent).toHaveLength(1);
		expect(outbox().every((row) => row.status === 'pending' && row.attemptCount === 0)).toBe(true);
		clock = new Date(clock.getTime() + 1_000);
		await n.tick();
		expect(sent).toHaveLength(1);
		clock = new Date(clock.getTime() + 5_000);
		await n.tick();
		expect(outbox().every((row) => row.status === 'sent')).toBe(true);
	});

	it('録画ごとの通知の設定が無効なら送らない', async () => {
		enable();
		addEvent('recording.finished', { status: 'completed' }, addRecording(randomUUID(), false));
		await notifier().tick();
		expect(sent).toHaveLength(0);
		expect(outbox()[0]?.status).toBe('skipped');
	});

	it('無効にしたら、積んであった通知も送らない', async () => {
		enable();
		addEvent('recording.finished', { status: 'completed' }, addRecording());
		const n = notifier({ readWebhookUrl: async () => null });
		await n.tick();
		expect(outbox()[0]?.status).toBe('pending');
		enable(false);
		await n.tick();
		expect(outbox()[0]?.status).toBe('skipped');
	});

	it('停止すると、送信どうしの待ちを打ち切ってすぐに終わる', async () => {
		enable();
		clock = new Date();
		addEvent('recording.finished', { status: 'completed' }, addRecording());
		addEvent('recording.finished', { status: 'partial' }, addRecording());
		const n = notifier({ now: () => new Date(), minSendIntervalMs: 60_000 });
		const ticking = n.tick();
		await waitFor(
			() => sent.length,
			(count) => count === 1,
		);
		const startedAt = Date.now();
		await n.stop();
		await ticking;
		expect(Date.now() - startedAt).toBeLessThan(1_000);
		expect(sent).toHaveLength(1);
	});

	it('無効の間の記録は、有効にしても送らない', async () => {
		enable(false);
		addEvent('recording.finished', { status: 'completed' }, addRecording());
		const n = notifier();
		await n.tick();
		clock = new Date(clock.getTime() + 1_000);
		enable(true);
		await n.tick();
		expect(sent).toHaveLength(0);
		expect(outbox()).toHaveLength(0);
	});

	it('Webhook URL が未登録なら送らずに送り直しを待ち、URL をログに出さない', async () => {
		enable();
		addEvent('recording.finished', { status: 'completed' }, addRecording());
		const n = notifier({ readWebhookUrl: async () => null });
		await n.tick();
		expect(sent).toHaveLength(0);
		expect(outbox()[0]).toMatchObject({ status: 'pending', lastError: 'WEBHOOK_NOT_CONFIGURED' });

		// 未登録の間は回数に数えない
		expect(outbox()[0]?.attemptCount).toBe(0);
		results = [{ ok: false, permanent: false, code: 'HTTP_500' }];
		const withUrl = notifier();
		clock = new Date(clock.getTime() + 6 * 60_000);
		await withUrl.tick();
		const text = JSON.stringify(log.lines());
		expect(text).toContain('NOTIFICATION_FAILED');
		expect(text).not.toContain('SECRETWEBHOOKTOKEN');
	});

	it('送信の例外や通知の失敗があっても、録画は最後まで進む', async () => {
		enable();
		const logger = createLogger({ destination: log.stream });
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine('normal'),
			logger,
			storageRoot: t.dir,
			pollIntervalMs: 50,
			retryPolicy: { maxAttempts: 0, initialDelayMs: 10, maxDelayMs: 40 },
		});
		const app = createApp({ db: t.db, logger, onRecordingQueued: () => worker?.tick() });
		const failing = notifier({
			now: () => new Date(),
			client: {
				send: async () => {
					throw new Error('送信の例外');
				},
			},
		});
		const timer = setInterval(() => void failing.tick(), 20);
		try {
			const res = await app.request('/api/v1/recordings', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...authenticatedHeaders(t.db) },
				body: JSON.stringify({
					url: 'https://youtu.be/dQw4w9WgXcQ',
					waitForLive: false,
					notificationEnabled: true,
				}),
			});
			const { id } = (await res.json()) as { id: string };
			const done = await waitFor(
				() => t.db.select().from(recordings).where(eq(recordings.id, id)).get(),
				(row) => row?.status === 'completed',
			);
			expect(done?.status).toBe('completed');
			await waitFor(outbox, (rows) => rows.some((row) => row.lastError === 'SEND_FAILED'));
		} finally {
			clearInterval(timer);
			await failing.stop();
		}
	});
});

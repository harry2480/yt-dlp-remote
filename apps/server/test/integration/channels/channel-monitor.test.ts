import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ServerEvent } from '@app/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	channelRules,
	channels,
	events,
	recordings,
	schedules,
} from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import type { ChannelLiveChecker } from '../../../src/monitoring/channel-checker';
import { type ChannelMonitor, createChannelMonitor } from '../../../src/monitoring/channel-monitor';
import { deleteChannel } from '../../../src/services/channel-service';
import { deleteRecordingHistory } from '../../../src/services/recording-history';
import { requestRecordingStop } from '../../../src/services/recording-service';
import { createRecordingWorker, type RecordingWorker } from '../../../src/workers/recording-worker';
import { createMockChannelChecker, createMockEngine, waitFor } from '../../helpers/mock-engine';
import { createTempDatabase } from '../../helpers/temp-database';

const MINUTE = 60_000;
const BASE_INTERVAL = 5 * MINUTE;
const CHANNEL_A = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const CHANNEL_B = 'UCbbbbbbbbbbbbbbbbbbbbbb';
const VIDEO_A = 'liveVideoA1';
const VIDEO_B = 'liveVideoB1';

type ChannelState = {
	state: string;
	videoId?: string;
	title?: string;
	entries?: { id: string; live_status: string }[];
	videos?: Record<string, { state: string; title?: string }>;
};

describe('チャンネル監視と自動録画', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let monitor: ChannelMonitor | undefined;
	let worker: RecordingWorker | undefined;
	let statesFile: string;
	let checkLog: string;
	let argsLog: string;
	const clock = { now: new Date('2026-12-20T10:00:00.000Z') };
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream, level: 'debug' });

	beforeEach(() => {
		t = createTempDatabase();
		statesFile = path.join(t.dir, 'channels.json');
		checkLog = path.join(t.dir, 'checks.log');
		argsLog = path.join(t.dir, 'args.json');
		writeFileSync(statesFile, '{}');
		clock.now = new Date('2026-12-20T10:00:00.000Z');
	});

	afterEach(async () => {
		await monitor?.stop();
		monitor = undefined;
		await worker?.shutdown();
		worker = undefined;
		t.dispose();
	});

	function setStates(states: Record<string, ChannelState>) {
		writeFileSync(statesFile, JSON.stringify(states));
	}

	function insertChannel(
		youtubeChannelId: string,
		overrides: Partial<typeof channels.$inferInsert> = {},
	): string {
		const id = randomUUID();
		t.db
			.insert(channels)
			.values({
				id,
				youtubeChannelId,
				name: `登録名 ${youtubeChannelId.slice(0, 4)}`,
				enabled: true,
				quality: '720p',
				includeKeywords: '[]',
				excludeKeywords: '[]',
				createdAt: clock.now,
				updatedAt: clock.now,
				...overrides,
			})
			.run();
		return id;
	}

	function channel(id: string) {
		const row = t.db.select().from(channels).where(eq(channels.id, id)).get();
		if (!row) throw new Error('チャンネルがありません');
		return row;
	}

	function allRecordings() {
		return t.db.select().from(recordings).all();
	}

	function checkedChannels(): string[] {
		if (!existsSync(checkLog)) return [];
		return readFileSync(checkLog, 'utf8')
			.split('\n')
			.filter((line) => line.startsWith('start '))
			.map((line) => line.slice('start '.length));
	}

	function setup(
		options: {
			checker?: ChannelLiveChecker;
			checkerOptions?: { timeoutMs?: number; maxOutputBytes?: number };
			onRecordingCreated?: (id: string) => void;
		} = {},
	) {
		const published: ServerEvent[] = [];
		const created: string[] = [];
		monitor = createChannelMonitor({
			db: t.db,
			logger,
			checker:
				options.checker ??
				createMockChannelChecker(
					{
						MOCK_YTDLP_CHANNELS_FILE: statesFile,
						MOCK_YTDLP_CHANNEL_LOG: checkLog,
						MOCK_YTDLP_ARGS_LOG: argsLog,
					},
					options.checkerOptions,
				),
			baseIntervalMs: BASE_INTERVAL,
			liveFromStart: true,
			now: () => clock.now,
			publish: (event) => published.push(event),
			onRecordingCreated: (id) => {
				created.push(id);
				options.onRecordingCreated?.(id);
			},
		});
		return { monitor, published, created };
	}

	it('公開で配信中のライブを検知し、チャンネルの設定で自動録画のジョブを作る', async () => {
		const channelId = insertChannel(CHANNEL_A, { quality: '480p' });
		setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '夜の配信' } });
		const { monitor, published, created } = setup();

		await monitor.runOnce();

		const [recording] = allRecordings();
		expect(allRecordings()).toHaveLength(1);
		expect(recording).toMatchObject({
			scheduleId: null,
			channelId,
			videoId: VIDEO_A,
			sourceUrl: `https://www.youtube.com/watch?v=${VIDEO_A}`,
			title: '夜の配信',
			channelName: 'Mock Channel',
			status: 'queued',
			requestedQuality: '480p',
			liveFromStart: true,
			waitForLive: false,
			endType: 'stream_end',
			endAt: null,
			durationSeconds: null,
			outputDirectory: null,
		});
		expect(created).toEqual([recording?.id]);
		expect(published).toEqual([
			{ type: 'recording.created', data: { recordingId: recording?.id, status: 'queued' } },
		]);
		const requested = t.db
			.select()
			.from(events)
			.where(eq(events.eventType, 'recording.requested'))
			.all();
		expect(requested).toHaveLength(1);
		expect(JSON.parse(requested[0]?.payload ?? '{}')).toEqual({
			videoId: VIDEO_A,
			channelId,
			source: 'channel_monitor',
		});
		expect(channel(channelId)).toMatchObject({
			lastCheckedAt: clock.now,
			lastError: null,
			consecutiveErrors: 0,
		});
	});

	it('yt-dlp には --ignore-config を付け、チャンネル ID から組み立てた URL を -- の後に渡す', async () => {
		insertChannel(CHANNEL_A);
		const { monitor } = setup();
		await monitor.runOnce();
		const args = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
		expect(args).toContain('--ignore-config');
		expect(args).toContain('--dump-single-json');
		expect(args.slice(-2)).toEqual(['--', `https://www.youtube.com/channel/${CHANNEL_A}/live`]);
	});

	it('配信していない・配信予定・公開でない・別チャンネルの動画は録画せず、確認の成功として記録する', async () => {
		const states: Record<string, ChannelState> = {
			UCoffline000000000000000: { state: 'offline' },
			UCupcoming00000000000000: { state: 'upcoming', videoId: 'upcoming001', title: '予定' },
			UCupcomingerr00000000000: { state: 'upcoming-error', videoId: 'upcoming002' },
			UCmembers000000000000000: { state: 'members', videoId: 'members0001', title: '限定' },
			UCotherchannel0000000000: { state: 'other-channel', videoId: 'otherch0001', title: '他' },
		};
		const ids = Object.keys(states).map((youtubeId) => insertChannel(youtubeId));
		setStates(states);
		const { monitor, created } = setup();

		await monitor.runOnce();

		expect(allRecordings()).toEqual([]);
		expect(created).toEqual([]);
		for (const id of ids) {
			expect(channel(id)).toMatchObject({
				lastCheckedAt: clock.now,
				lastError: null,
				consecutiveErrors: 0,
			});
		}
	});

	it('有効なチャンネルを 1 件ずつ順に確認し、無効なチャンネルは確認しない', async () => {
		insertChannel(CHANNEL_A);
		insertChannel(CHANNEL_B);
		insertChannel('UCdisabled00000000000000', { enabled: false });
		const { monitor } = setup();

		await monitor.runOnce();

		const lines = readFileSync(checkLog, 'utf8').trim().split('\n');
		expect(lines).toEqual([
			`start ${CHANNEL_A}`,
			`end ${CHANNEL_A}`,
			`start ${CHANNEL_B}`,
			`end ${CHANNEL_B}`,
		]);
	});

	it('確認の間隔（channel_check_interval）が過ぎるまでは確認し直さない', async () => {
		insertChannel(CHANNEL_A);
		const { monitor } = setup();

		await monitor.runOnce();
		clock.now = new Date(clock.now.getTime() + BASE_INTERVAL - 1);
		await monitor.runOnce();
		expect(checkedChannels()).toHaveLength(1);

		clock.now = new Date(clock.now.getTime() + 1);
		await monitor.runOnce();
		expect(checkedChannels()).toHaveLength(2);
	});

	it('エラーが続くと間隔を 2 倍ずつ延ばし、成功したら元に戻す', async () => {
		const channelId = insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'error' } });
		const { monitor } = setup();
		const start = clock.now.getTime();
		const at = (minutes: number) => {
			clock.now = new Date(start + minutes * MINUTE);
		};

		await monitor.runOnce();
		expect(channel(channelId)).toMatchObject({ consecutiveErrors: 1 });
		expect(channel(channelId).lastError).toContain('yt-dlp で配信状態を確認できませんでした');
		expect(channel(channelId).lastError).toContain('HTTP Error 429');

		// 1 回のエラーで 10 分に延びる
		at(9);
		await monitor.runOnce();
		expect(checkedChannels()).toHaveLength(1);
		at(10);
		await monitor.runOnce();
		expect(channel(channelId).consecutiveErrors).toBe(2);

		// 2 回で 20 分
		at(29);
		await monitor.runOnce();
		expect(checkedChannels()).toHaveLength(2);
		at(30);
		setStates({ [CHANNEL_A]: { state: 'offline' } });
		await monitor.runOnce();
		expect(channel(channelId)).toMatchObject({ consecutiveErrors: 0, lastError: null });

		// 成功したら 5 分に戻る
		at(35);
		await monitor.runOnce();
		expect(checkedChannels()).toHaveLength(4);
	});

	it('エラーの内容に秘密情報を残さない', async () => {
		const channelId = insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'secret-error' } });
		const { monitor } = setup();
		await monitor.runOnce();
		expect(channel(channelId).lastError).toContain('ERROR: request failed');
		expect(channel(channelId).lastError).not.toContain('SECRETVALUE123');
		expect(JSON.stringify(log.lines())).not.toContain('SECRETVALUE123');
	});

	it('出力を解釈できない・大きすぎる・時間切れはエラーとして記録する', async () => {
		const invalid = insertChannel('UCinvalid000000000000000');
		const huge = insertChannel('UChuge000000000000000000');
		const hang = insertChannel('UChang000000000000000000');
		setStates({
			UCinvalid000000000000000: { state: 'invalid' },
			UChuge000000000000000000: { state: 'huge' },
			UChang000000000000000000: { state: 'hang' },
		});
		const { monitor } = setup({
			checkerOptions: { timeoutMs: 1_000, maxOutputBytes: 1024 * 1024 },
		});

		await monitor.runOnce();

		expect(channel(invalid).lastError).toBe('yt-dlp の出力を解釈できませんでした');
		expect(channel(huge).lastError).toBe('yt-dlp の出力が大きすぎるため、確認を打ち切りました');
		expect(channel(hang).lastError).toBe('配信状態の確認が時間内に終わりませんでした');
		for (const id of [invalid, huge, hang]) expect(channel(id).consecutiveErrors).toBe(1);
	});

	it('タイトルの絞り込み（含む・除外キーワード、NFKC・大文字小文字を区別しない）に合うものだけを録画する', async () => {
		insertChannel(CHANNEL_A, {
			includeKeywords: JSON.stringify(['ｶﾗｵｹ', 'KARAOKE']),
			excludeKeywords: JSON.stringify(['切り抜き']),
		});
		insertChannel(CHANNEL_B, {
			includeKeywords: JSON.stringify(['歌枠']),
			excludeKeywords: JSON.stringify(['切り抜き']),
		});
		insertChannel('UCcccccccccccccccccccccc', { includeKeywords: JSON.stringify(['歌枠']) });
		setStates({
			[CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: 'カラオケ karaoke night' },
			[CHANNEL_B]: { state: 'live', videoId: VIDEO_B, title: '歌枠 切り抜き' },
			UCcccccccccccccccccccccc: { state: 'live', videoId: 'liveVideoC1', title: '雑談' },
		});
		const { monitor } = setup();

		await monitor.runOnce();

		expect(allRecordings().map((r) => r.videoId)).toEqual([VIDEO_A]);
	});

	it('同じ動画の録画が状態を問わず 1 件でもあれば、自動では録画を作らない', async () => {
		insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
		// 取り消した録画が残っている
		t.db
			.insert(recordings)
			.values({
				id: randomUUID(),
				videoId: VIDEO_A,
				sourceUrl: `https://www.youtube.com/watch?v=${VIDEO_A}`,
				status: 'cancelled',
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endType: 'stream_end',
				notificationEnabled: false,
				requestedAt: clock.now,
				createdAt: clock.now,
				updatedAt: clock.now,
			})
			.run();
		const { monitor, created } = setup();

		await monitor.runOnce();
		expect(allRecordings()).toHaveLength(1);
		expect(created).toEqual([]);
	});

	it('同じ動画の未実行の予約があれば自動録画を作らない（予約の側で録画する）', async () => {
		insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
		t.db
			.insert(schedules)
			.values({
				id: randomUUID(),
				videoId: VIDEO_A,
				sourceUrl: `https://www.youtube.com/watch?v=${VIDEO_A}`,
				scheduledAt: new Date(clock.now.getTime() + 60 * MINUTE),
				triggerType: 'scheduled_time',
				endType: 'stream_end',
				waitForLive: true,
				liveFromStart: true,
				quality: '1080p',
				notificationEnabled: false,
				status: 'scheduled',
				createdAt: clock.now,
				updatedAt: clock.now,
			})
			.run();
		const { monitor, created } = setup();

		await monitor.runOnce();
		expect(allRecordings()).toEqual([]);
		expect(created).toEqual([]);
	});

	it('配信が続いていても、2 回目以降の確認で同じ動画の録画を重ねて作らない', async () => {
		insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
		const { monitor, created } = setup();

		await monitor.runOnce();
		clock.now = new Date(clock.now.getTime() + BASE_INTERVAL);
		await monitor.runOnce();

		expect(checkedChannels()).toHaveLength(2);
		expect(allRecordings()).toHaveLength(1);
		expect(created).toHaveLength(1);
	});

	it('確認の間に無効化されたチャンネルでは録画を作らない', async () => {
		const channelId = insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
		const inner = createMockChannelChecker({ MOCK_YTDLP_CHANNELS_FILE: statesFile });
		const { monitor } = setup({
			checker: {
				async check(id, signal) {
					const result = await inner.check(id, signal);
					t.db.update(channels).set({ enabled: false }).where(eq(channels.id, channelId)).run();
					return result;
				},
			},
		});

		await monitor.runOnce();
		expect(allRecordings()).toEqual([]);
	});

	it('停止すると実行中の確認プロセスを止め、エラーとして記録しない', async () => {
		const channelId = insertChannel(CHANNEL_A);
		insertChannel(CHANNEL_B);
		setStates({ [CHANNEL_A]: { state: 'hang' } });
		const { monitor } = setup();

		const running = monitor.runOnce();
		await waitFor(checkedChannels, (checked) => checked.length === 1);
		const startedAt = Date.now();
		await monitor.stop();
		await running;

		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(channel(channelId)).toMatchObject({
			lastCheckedAt: null,
			lastError: null,
			consecutiveErrors: 0,
		});
		// 止めた後は残りのチャンネルを確認しない
		expect(checkedChannels()).toEqual([CHANNEL_A]);
		await monitor.runOnce();
		expect(checkedChannels()).toEqual([CHANNEL_A]);
	});

	it('作った録画ジョブは録画ワーカーの通常の流れで録画される', async () => {
		worker = createRecordingWorker({
			db: t.db,
			engine: createMockEngine('normal'),
			logger,
			storageRoot: t.dir,
			// 監視と同じ時計を使う。実際の日時だと、固定した日付を過ぎてから待機期限切れ（missed）になる
			now: () => clock.now,
			// ワーカーの周期では間に合わない間隔にして、監視からの通知で起動することを確かめる
			pollIntervalMs: 60_000,
		});
		worker.start();
		insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
		const recordingWorker = worker;
		const { monitor } = setup({ onRecordingCreated: () => recordingWorker.tick() });

		await monitor.runOnce();

		const [done] = await waitFor(allRecordings, (rows) => rows[0]?.status === 'completed', 10_000);
		expect(done).toMatchObject({ videoId: VIDEO_A, status: 'completed' });
	});

	it('チャンネルを削除しても自動録画の履歴は残り、channel_id は NULL になる', async () => {
		const channelId = insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
		const { monitor } = setup();
		await monitor.runOnce();

		const result = deleteChannel({ db: t.db }, channelId);
		expect(result.ok).toBe(true);
		expect(allRecordings()).toMatchObject([{ videoId: VIDEO_A, channelId: null }]);
	});

	function videoChecks(): string[] {
		if (!existsSync(checkLog)) return [];
		return readFileSync(checkLog, 'utf8')
			.split('\n')
			.filter((line) => line.startsWith('video '))
			.map((line) => line.slice('video '.length));
	}

	it('/live がライブの一覧を返すときは、配信中の候補を動画の URL で確かめてから録画する', async () => {
		const channelId = insertChannel(CHANNEL_A);
		setStates({
			[CHANNEL_A]: {
				state: 'live-list',
				entries: [
					{ id: 'archive0001', live_status: 'was_live' },
					{ id: 'members0001', live_status: 'is_live' },
					{ id: VIDEO_A, live_status: 'is_live' },
				],
				videos: {
					members0001: { state: 'members', title: 'メンバー限定' },
					[VIDEO_A]: { state: 'live', title: '一覧の配信' },
				},
			},
		});
		const { monitor, created } = setup();

		await monitor.runOnce();

		// 配信中の候補だけを確かめ、アーカイブは問い合わせない
		expect(videoChecks()).toEqual(['members0001', VIDEO_A]);
		expect(allRecordings()).toMatchObject([{ videoId: VIDEO_A, title: '一覧の配信', channelId }]);
		expect(created).toHaveLength(1);
		const args = JSON.parse(readFileSync(argsLog, 'utf8')) as string[];
		expect(args).toContain('--ignore-config');
		expect(args.slice(-2)).toEqual(['--', `https://www.youtube.com/watch?v=${VIDEO_A}`]);
		expect(channel(channelId)).toMatchObject({ consecutiveErrors: 0, lastError: null });
	});

	it('ライブの一覧に配信中が無い・上限より後ろにしか無いときは録画せず、動画を問い合わせない', async () => {
		const channelId = insertChannel(CHANNEL_A);
		const archives = Array.from({ length: 10 }, (_, i) => ({
			id: `archive${String(i).padStart(4, '0')}`,
			live_status: 'was_live',
		}));
		setStates({
			[CHANNEL_A]: {
				state: 'live-list',
				entries: [...archives, { id: VIDEO_A, live_status: 'is_live' }],
				videos: { [VIDEO_A]: { state: 'live', title: '後ろの配信' } },
			},
		});
		const { monitor } = setup();

		await monitor.runOnce();

		expect(videoChecks()).toEqual([]);
		expect(allRecordings()).toEqual([]);
		expect(channel(channelId)).toMatchObject({ consecutiveErrors: 0, lastError: null });
	});

	it('一覧の候補を確かめられなければエラーとして記録する', async () => {
		const channelId = insertChannel(CHANNEL_A);
		setStates({
			[CHANNEL_A]: {
				state: 'live-list',
				entries: [{ id: VIDEO_A, live_status: 'is_live' }],
				videos: { [VIDEO_A]: { state: 'error' } },
			},
		});
		const { monitor } = setup();

		await monitor.runOnce();

		expect(allRecordings()).toEqual([]);
		expect(channel(channelId).consecutiveErrors).toBe(1);
		expect(channel(channelId).lastError).toContain('HTTP Error 429');
	});

	it('自動録画を止めて履歴を削除しても、同じ配信を自動では録り直さない', async () => {
		insertChannel(CHANNEL_A);
		setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
		const { monitor, created } = setup();

		await monitor.runOnce();
		const [recording] = allRecordings();
		if (!recording) throw new Error('録画がありません');
		expect(requestRecordingStop({ db: t.db }, recording.id)).toMatchObject({
			ok: true,
			status: 'cancelled',
		});
		expect(deleteRecordingHistory({ db: t.db }, recording.id)).toEqual({ ok: true });
		expect(allRecordings()).toEqual([]);

		clock.now = new Date(clock.now.getTime() + BASE_INTERVAL);
		await monitor.runOnce();

		expect(checkedChannels()).toHaveLength(2);
		expect(allRecordings()).toEqual([]);
		expect(created).toHaveLength(1);
	});

	it('一巡の途中で無効化・削除されたチャンネルは確認しない', async () => {
		insertChannel(CHANNEL_A);
		const disabled = insertChannel(CHANNEL_B);
		const deleted = insertChannel('UCcccccccccccccccccccccc');
		const inner = createMockChannelChecker({
			MOCK_YTDLP_CHANNELS_FILE: statesFile,
			MOCK_YTDLP_CHANNEL_LOG: checkLog,
		});
		const { monitor } = setup({
			checker: {
				async check(id, signal) {
					const result = await inner.check(id, signal);
					// 1 件目の確認中に、残りのチャンネルを無効化・削除する
					t.db.update(channels).set({ enabled: false }).where(eq(channels.id, disabled)).run();
					deleteChannel({ db: t.db }, deleted);
					return result;
				},
			},
		});

		await monitor.runOnce();

		expect(checkedChannels()).toEqual([CHANNEL_A]);
		expect(channel(disabled).lastCheckedAt).toBeNull();
	});

	describe('定期録画ルール（監視する時間帯、FR-015）', () => {
		/** Asia/Tokyo の壁時計の時刻。2026-12-20 は日曜 */
		function tokyo(value: string): Date {
			return new Date(`${value}:00+09:00`);
		}

		function insertRule(
			channelId: string,
			overrides: Partial<typeof channelRules.$inferInsert> = {},
		): string {
			const id = randomUUID();
			t.db
				.insert(channelRules)
				.values({
					id,
					channelId,
					daysOfWeek: '[0]',
					startTime: '20:00',
					durationMinutes: 120,
					validUntil: null,
					enabled: true,
					createdAt: clock.now,
					updatedAt: clock.now,
					...overrides,
				})
				.run();
			return id;
		}

		it('時間帯の外のチャンネルは確認せず、時間帯に入ったら確認する。ルールの無いチャンネルは常に確認する', async () => {
			const ruled = insertChannel(CHANNEL_A);
			insertRule(ruled);
			insertChannel(CHANNEL_B);
			setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
			const { monitor } = setup();

			clock.now = tokyo('2026-12-20T19:59');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_B]);
			expect(channel(ruled).lastCheckedAt).toBeNull();
			// 時間帯の外では配信中でも録画を作らない。予約も前もって作らない
			expect(allRecordings()).toEqual([]);
			expect(t.db.select().from(schedules).all()).toEqual([]);

			clock.now = tokyo('2026-12-20T20:00');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_B, CHANNEL_A]);
			expect(allRecordings().map((r) => [r.channelId, r.videoId])).toEqual([[ruled, VIDEO_A]]);

			// 時間帯の終わり（22:00）からは確認しない。ルールの無いチャンネルは確認を続ける
			clock.now = tokyo('2026-12-20T22:00');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_B, CHANNEL_A, CHANNEL_B]);
		});

		it('日をまたぐ時間帯は開始時刻の曜日で判定し、翌日の続きの間も確認する', async () => {
			const channelId = insertChannel(CHANNEL_A);
			// 土曜 23:00 から 3 時間（日曜 02:00 まで）
			insertRule(channelId, { daysOfWeek: '[6]', startTime: '23:00', durationMinutes: 180 });
			const { monitor } = setup();

			clock.now = tokyo('2026-12-20T01:30');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_A]);

			// 日曜 23:00 は対象の曜日ではない
			clock.now = tokyo('2026-12-20T23:30');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_A]);
		});

		it('有効なルールのどれかの時間帯の中だけ確認し、無効なルールしか無いチャンネルは常に確認する', async () => {
			const both = insertChannel(CHANNEL_A);
			insertRule(both, { startTime: '08:00', durationMinutes: 60 });
			insertRule(both, { startTime: '20:00', durationMinutes: 60 });
			const disabledOnly = insertChannel(CHANNEL_B);
			insertRule(disabledOnly, { startTime: '08:00', durationMinutes: 60, enabled: false });
			insertRule(disabledOnly, {
				startTime: '08:00',
				durationMinutes: 60,
				enabled: false,
				validUntil: '2026-12-19',
			});
			const { monitor } = setup();

			clock.now = tokyo('2026-12-20T12:00');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_B]);

			clock.now = tokyo('2026-12-20T20:30');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_B, CHANNEL_A, CHANNEL_B]);
		});

		it('有効なルールがすべて期限切れのチャンネルは確認せず、期限を延ばすと再開する', async () => {
			const expired = insertChannel(CHANNEL_A);
			const ruleId = insertRule(expired, {
				daysOfWeek: '[0,1,2,3,4,5,6]',
				startTime: '00:00',
				durationMinutes: 24 * 60,
				validUntil: '2026-12-19',
			});
			// 無効なルールが別にあっても、期限切れの有効なルールがあれば確認しない
			insertRule(expired, { enabled: false });
			insertChannel(CHANNEL_B);
			const { monitor } = setup();

			clock.now = tokyo('2026-12-20T12:00');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_B]);
			expect(channel(expired).lastCheckedAt).toBeNull();

			t.db
				.update(channelRules)
				.set({ validUntil: '2026-12-31' })
				.where(eq(channelRules.id, ruleId))
				.run();
			clock.now = tokyo('2026-12-20T12:05');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_B, CHANNEL_A, CHANNEL_B]);
		});

		it('有効期限の日の終わり（Asia/Tokyo）までは確認し、次の日からは確認しない', async () => {
			const channelId = insertChannel(CHANNEL_A);
			insertRule(channelId, {
				daysOfWeek: '[0,1,2,3,4,5,6]',
				startTime: '20:00',
				durationMinutes: 60,
				validUntil: '2026-12-20',
			});
			const { monitor } = setup();

			clock.now = tokyo('2026-12-20T20:30');
			await monitor.runOnce();
			clock.now = tokyo('2026-12-20T23:59');
			await monitor.runOnce();
			expect(checkedChannels()).toEqual([CHANNEL_A]);

			// 期限を過ぎたルールも数え続け、どの時間帯にも入らない（利用者の判断）
			for (const at of ['2026-12-21T00:00', '2026-12-21T20:00', '2026-12-21T20:30']) {
				clock.now = tokyo(at);
				await monitor.runOnce();
			}
			expect(checkedChannels()).toEqual([CHANNEL_A]);
		});

		it('エラーが続いたチャンネルも次の時間帯の開始時刻ちょうどに確認し、時間帯の中では延ばした間隔を守る', async () => {
			const channelId = insertChannel(CHANNEL_A);
			insertRule(channelId, {
				daysOfWeek: '[0,1,2,3,4,5,6]',
				startTime: '20:00',
				durationMinutes: 120,
			});
			setStates({ [CHANNEL_A]: { state: 'error' } });
			const { monitor } = setup();

			// 前日の時間帯でエラーが 3 回続く（エラーのたびに間隔は 10 分 → 20 分 → 40 分と延びる）
			for (const at of ['2026-12-19T20:00', '2026-12-19T20:10', '2026-12-19T20:30']) {
				clock.now = tokyo(at);
				await monitor.runOnce();
			}
			expect(channel(channelId).consecutiveErrors).toBe(3);
			expect(checkedChannels()).toHaveLength(3);
			// 時間帯の中では延ばした間隔（40 分後の 21:10）まで確認しない。時間帯の外でも確認しない
			for (const at of ['2026-12-19T21:09', '2026-12-19T22:00', '2026-12-20T19:59']) {
				clock.now = tokyo(at);
				await monitor.runOnce();
			}
			expect(checkedChannels()).toHaveLength(3);

			// 翌日の開始時刻ちょうどに確認する
			clock.now = tokyo('2026-12-20T20:00');
			await monitor.runOnce();
			expect(checkedChannels()).toHaveLength(4);
			expect(channel(channelId).consecutiveErrors).toBe(4);

			// 時間帯の中でも、延ばした間隔（5 分 × 2^4 = 80 分 → 上限 60 分）を守る
			clock.now = tokyo('2026-12-20T20:59');
			await monitor.runOnce();
			expect(checkedChannels()).toHaveLength(4);
			clock.now = tokyo('2026-12-20T21:00');
			await monitor.runOnce();
			expect(checkedChannels()).toHaveLength(5);
		});

		it('時間帯が終わっても、録画中の録画は止めない', async () => {
			worker = createRecordingWorker({
				db: t.db,
				engine: createMockEngine('long'),
				logger,
				storageRoot: t.dir,
				// 監視と同じ時計を使う。実際の日時だと、固定した日付を過ぎてから待機期限切れ（missed）になる
				now: () => clock.now,
				pollIntervalMs: 60_000,
			});
			worker.start();
			const channelId = insertChannel(CHANNEL_A);
			insertRule(channelId, { startTime: '20:00', durationMinutes: 30 });
			setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
			const recordingWorker = worker;
			const { monitor } = setup({ onRecordingCreated: () => recordingWorker.tick() });

			clock.now = tokyo('2026-12-20T20:10');
			await monitor.runOnce();
			await waitFor(allRecordings, (rows) => rows[0]?.status === 'recording', 10_000);

			clock.now = tokyo('2026-12-20T20:45');
			await monitor.runOnce();

			expect(checkedChannels()).toEqual([CHANNEL_A]);
			const [recording] = allRecordings();
			expect(recording).toMatchObject({ status: 'recording', stopRequestedAt: null });
		});

		/** 確認の間（yt-dlp の実行中）に何かを起こす checker */
		function checkerDuring(during: () => void): ChannelLiveChecker {
			const inner = createMockChannelChecker({
				MOCK_YTDLP_CHANNELS_FILE: statesFile,
				MOCK_YTDLP_CHANNEL_LOG: checkLog,
			});
			return {
				async check(id, signal) {
					const result = await inner.check(id, signal);
					during();
					return result;
				},
			};
		}

		it('確認の間に時間帯が終わったら、返ってきた配信から録画を作らない', async () => {
			const channelId = insertChannel(CHANNEL_A);
			insertRule(channelId, { startTime: '20:00', durationMinutes: 30 });
			setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
			const { monitor, created } = setup({
				checker: checkerDuring(() => {
					clock.now = tokyo('2026-12-20T20:30');
				}),
			});

			clock.now = tokyo('2026-12-20T20:29');
			await monitor.runOnce();

			expect(checkedChannels()).toEqual([CHANNEL_A]);
			expect(allRecordings()).toEqual([]);
			expect(created).toEqual([]);
			expect(log.lines().some((line) => line.reason === 'outside_window')).toBe(true);
		});

		it('確認の間にルールを変えて対象外にしたら録画を作らず、時間帯の中のままなら作る', async () => {
			const channelId = insertChannel(CHANNEL_A);
			const ruleId = insertRule(channelId, { startTime: '20:00', durationMinutes: 60 });
			setStates({ [CHANNEL_A]: { state: 'live', videoId: VIDEO_A, title: '配信' } });
			let during = () => {
				t.db
					.update(channelRules)
					.set({ startTime: '08:00' })
					.where(eq(channelRules.id, ruleId))
					.run();
			};
			const { monitor, created } = setup({ checker: checkerDuring(() => during()) });

			clock.now = tokyo('2026-12-20T20:10');
			await monitor.runOnce();
			expect(allRecordings()).toEqual([]);

			// ルールを戻し、確認の間に時刻が進んでも時間帯の中なら録画を作る
			t.db
				.update(channelRules)
				.set({ startTime: '20:00' })
				.where(eq(channelRules.id, ruleId))
				.run();
			during = () => {
				clock.now = tokyo('2026-12-20T20:59');
			};
			clock.now = tokyo('2026-12-20T20:20');
			await monitor.runOnce();
			expect(allRecordings().map((r) => r.videoId)).toEqual([VIDEO_A]);
			expect(created).toHaveLength(1);
		});

		it('一巡の途中で時間帯の外になるようにルールを変えたチャンネルは確認しない', async () => {
			insertChannel(CHANNEL_A);
			const changed = insertChannel(CHANNEL_B);
			const inner = createMockChannelChecker({
				MOCK_YTDLP_CHANNELS_FILE: statesFile,
				MOCK_YTDLP_CHANNEL_LOG: checkLog,
			});
			const { monitor } = setup({
				checker: {
					async check(id, signal) {
						const result = await inner.check(id, signal);
						// 1 件目の確認中に、2 件目のチャンネルへ時間帯の外のルールを付ける
						insertRule(changed, { startTime: '08:00', durationMinutes: 60 });
						return result;
					},
				},
			});

			clock.now = tokyo('2026-12-20T12:00');
			await monitor.runOnce();

			expect(checkedChannels()).toEqual([CHANNEL_A]);
		});
	});
});

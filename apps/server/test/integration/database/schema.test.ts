import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	ACTIVE_VIDEO_CONFLICT,
	isActiveVideoConflict,
	runMigrations,
} from '../../../src/database/client';
import {
	channelRules,
	channels,
	recordingAttempts,
	recordingFiles,
	recordings,
	schedules,
} from '../../../src/database/schema';
import { createTempDatabase } from '../../helpers/temp-database';

type TempDb = ReturnType<typeof createTempDatabase>;

const VIDEO = 'dQw4w9WgXcQ';
const now = new Date('2026-12-05T00:00:00Z');

function newRecording(overrides: Partial<typeof recordings.$inferInsert> = {}) {
	return {
		id: randomUUID(),
		videoId: VIDEO,
		sourceUrl: `https://www.youtube.com/watch?v=${VIDEO}`,
		status: 'queued',
		requestedQuality: '1080p',
		liveFromStart: true,
		waitForLive: false,
		endType: 'stream_end',
		notificationEnabled: false,
		requestedAt: now,
		createdAt: now,
		updatedAt: now,
		...overrides,
	} satisfies typeof recordings.$inferInsert;
}

function newSchedule(overrides: Partial<typeof schedules.$inferInsert> = {}) {
	return {
		id: randomUUID(),
		videoId: VIDEO,
		sourceUrl: `https://www.youtube.com/watch?v=${VIDEO}`,
		scheduledAt: new Date('2026-12-20T09:00:00Z'),
		triggerType: 'scheduled_time',
		endType: 'stream_end',
		waitForLive: true,
		liveFromStart: true,
		quality: '1080p',
		notificationEnabled: false,
		status: 'scheduled',
		createdAt: now,
		updatedAt: now,
		...overrides,
	} satisfies typeof schedules.$inferInsert;
}

describe('SQLite スキーマ', () => {
	let t: TempDb;

	beforeEach(() => {
		t = createTempDatabase();
	});

	afterEach(() => {
		t.dispose();
	});

	it('空の DB にマイグレーションを適用し、§9.1〜§9.10.1 のテーブルを作る', () => {
		const tables = t.sqlite
			.prepare(
				"select name from sqlite_master where type = 'table' and name not like '\\_\\_%' escape '\\' and name not like 'sqlite_%' order by name",
			)
			.all()
			.map((r) => (r as { name: string }).name);
		expect(tables).toEqual([
			'api_tokens',
			'channel_rules',
			'channels',
			'events',
			'notification_outbox',
			'recording_attempts',
			'recording_files',
			'recordings',
			'schedules',
			'sessions',
			'settings',
		]);
	});

	describe('channels（§9.10）', () => {
		const CHANNEL_ID = 'UCabcdefghijklmnopqrstuv';

		function newChannel(overrides: Partial<typeof channels.$inferInsert> = {}) {
			return {
				id: randomUUID(),
				youtubeChannelId: CHANNEL_ID,
				name: 'テストチャンネル',
				enabled: true,
				quality: '1080p',
				createdAt: now,
				updatedAt: now,
				...overrides,
			} satisfies typeof channels.$inferInsert;
		}

		it('キーワードは空の JSON 配列、連続エラー数は 0 で始まる', () => {
			const channel = newChannel();
			t.db.insert(channels).values(channel).run();
			const row = t.db.select().from(channels).where(eq(channels.id, channel.id)).get();
			expect(row).toMatchObject({
				includeKeywords: '[]',
				excludeKeywords: '[]',
				consecutiveErrors: 0,
				lastCheckedAt: null,
				lastError: null,
			});
		});

		it('同じチャンネル ID は 2 件登録できない', () => {
			t.db.insert(channels).values(newChannel()).run();
			expect(() => t.db.insert(channels).values(newChannel()).run()).toThrow(/UNIQUE/);
		});

		it('定義外の画質・負の連続エラー数・JSON でないキーワードは CHECK 制約で拒否する', () => {
			expect(() =>
				t.db
					.insert(channels)
					.values(newChannel({ quality: '4320p' as '1080p' }))
					.run(),
			).toThrow(/CHECK/);
			expect(() =>
				t.db
					.insert(channels)
					.values(newChannel({ consecutiveErrors: -1 }))
					.run(),
			).toThrow(/CHECK/);
			expect(() =>
				t.db
					.insert(channels)
					.values(newChannel({ includeKeywords: 'not json' }))
					.run(),
			).toThrow(/CHECK/);
		});
	});

	describe('channel_rules（§9.10.1）', () => {
		function insertChannel(): string {
			const id = randomUUID();
			t.db
				.insert(channels)
				.values({
					id,
					youtubeChannelId: 'UCabcdefghijklmnopqrstuv',
					name: 'テストチャンネル',
					enabled: true,
					quality: '1080p',
					createdAt: now,
					updatedAt: now,
				})
				.run();
			return id;
		}

		function newRule(channelId: string, overrides: Partial<typeof channelRules.$inferInsert> = {}) {
			return {
				id: randomUUID(),
				channelId,
				daysOfWeek: '[5]',
				startTime: '23:00',
				durationMinutes: 180,
				enabled: true,
				createdAt: now,
				updatedAt: now,
				...overrides,
			} satisfies typeof channelRules.$inferInsert;
		}

		it('1 つのチャンネルに複数のルールを付けられ、チャンネルを削除するとルールも消える', () => {
			const channelId = insertChannel();
			t.db.insert(channelRules).values(newRule(channelId)).run();
			t.db
				.insert(channelRules)
				.values(newRule(channelId, { validUntil: '2027-03-31' }))
				.run();
			expect(t.db.select().from(channelRules).all()).toHaveLength(2);
			t.db.delete(channels).where(eq(channels.id, channelId)).run();
			expect(t.db.select().from(channelRules).all()).toEqual([]);
		});

		it('存在しないチャンネルへのルールは外部キー制約で拒否する', () => {
			expect(() => t.db.insert(channelRules).values(newRule('missing')).run()).toThrow(
				/FOREIGN KEY/,
			);
		});

		it('JSON でない曜日・形式の違う時刻と日付・範囲外の長さは CHECK 制約で拒否する', () => {
			const channelId = insertChannel();
			for (const overrides of [
				{ daysOfWeek: 'not json' },
				{ startTime: '9:00' },
				{ startTime: '23:00:00' },
				{ durationMinutes: 0 },
				{ durationMinutes: 1441 },
				{ validUntil: '2027/03/31' },
			]) {
				expect(() => t.db.insert(channelRules).values(newRule(channelId, overrides)).run()).toThrow(
					/CHECK/,
				);
			}
		});
	});

	it('WAL モードと外部キー制約を有効にして開く', () => {
		expect(t.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
		expect(t.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
	});

	it('マイグレーションを再実行しても失敗せず、外部キー制約は有効なまま', () => {
		expect(() => runMigrations(t)).not.toThrow();
		expect(t.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
	});

	it('重複防止のトリガーが作られている', () => {
		const triggers = t.sqlite
			.prepare("select name from sqlite_master where type = 'trigger' order by name")
			.all()
			.map((r) => (r as { name: string }).name);
		expect(triggers).toEqual([
			'recordings_active_video_guard_insert',
			'recordings_active_video_guard_update',
			'schedules_active_video_guard_insert',
			'schedules_active_video_guard_update',
		]);
	});

	it('予約は物理削除できない（録画から参照されている場合）', () => {
		const schedule = newSchedule({ status: 'dispatched' });
		t.db.insert(schedules).values(schedule).run();
		t.db
			.insert(recordings)
			.values(newRecording({ scheduleId: schedule.id, status: 'completed' }))
			.run();
		expect(() => t.db.delete(schedules).where(eq(schedules.id, schedule.id)).run()).toThrow(
			/FOREIGN KEY/,
		);
	});

	it('ファイル行が残る録画は削除できない', () => {
		const recording = newRecording({ status: 'completed' });
		t.db.insert(recordings).values(recording).run();
		t.db
			.insert(recordingFiles)
			.values({
				id: randomUUID(),
				recordingId: recording.id,
				filePath: '/tmp/x.mp4',
				fileType: 'video',
				verificationStatus: 'verified',
				availabilityStatus: 'available',
				createdAt: now,
				updatedAt: now,
			})
			.run();
		expect(() => t.db.delete(recordings).where(eq(recordings.id, recording.id)).run()).toThrow(
			/FOREIGN KEY/,
		);
	});

	it('存在しない録画を参照する試行は外部キー制約で拒否する', () => {
		expect(() =>
			t.db
				.insert(recordingAttempts)
				.values({ id: randomUUID(), recordingId: 'missing', attemptNumber: 1, status: 'running' })
				.run(),
		).toThrow(/FOREIGN KEY/);
	});

	it('定義外のステータスは CHECK 制約で拒否する', () => {
		expect(() =>
			t.db
				.insert(recordings)
				.values(newRecording({ status: 'unknown' as never }))
				.run(),
		).toThrow(/CHECK/);
	});

	describe('recordings.schedule_id の一意制約', () => {
		it('同じ予約から 2 件目の録画ジョブを作れない', () => {
			const schedule = newSchedule();
			t.db.insert(schedules).values(schedule).run();
			t.db
				.insert(recordings)
				.values(newRecording({ scheduleId: schedule.id, status: 'completed' }))
				.run();
			expect(() =>
				t.db
					.insert(recordings)
					.values(newRecording({ scheduleId: schedule.id, status: 'completed' }))
					.run(),
			).toThrow(/UNIQUE/);
		});

		it('即時録画（schedule_id が NULL）は何件でも作れる', () => {
			t.db
				.insert(recordings)
				.values(newRecording({ status: 'completed' }))
				.run();
			t.db
				.insert(recordings)
				.values(newRecording({ status: 'failed' }))
				.run();
			expect(t.db.select().from(recordings).all()).toHaveLength(2);
		});
	});

	describe('同一動画 ID の重複防止（§9.11）', () => {
		it.each([
			'queued',
			'waiting',
			'starting',
			'recording',
			'retrying',
			'stopping',
			'processing',
		] as const)('未終了の録画（%s）があれば同じ動画の録画を登録できない', (status) => {
			t.db.insert(recordings).values(newRecording({ status })).run();
			expect(() => t.db.insert(recordings).values(newRecording()).run()).toThrow(/UNIQUE/);
		});

		it.each(['completed', 'partial', 'failed', 'interrupted', 'cancelled', 'missed'] as const)(
			'終了済みの録画（%s）しか無ければ同じ動画を再登録できる',
			(status) => {
				t.db.insert(recordings).values(newRecording({ status })).run();
				expect(() => t.db.insert(recordings).values(newRecording()).run()).not.toThrow();
			},
		);

		it('未実行の予約が同じ動画に 2 件あってはならない', () => {
			t.db.insert(schedules).values(newSchedule()).run();
			expect(() => t.db.insert(schedules).values(newSchedule()).run()).toThrow(/UNIQUE/);
		});

		it('取消済みの予約しか無ければ同じ動画を予約できる', () => {
			t.db
				.insert(schedules)
				.values(newSchedule({ status: 'cancelled' }))
				.run();
			expect(() => t.db.insert(schedules).values(newSchedule()).run()).not.toThrow();
		});

		it('未実行の予約がある動画は即時録画できない', () => {
			t.db.insert(schedules).values(newSchedule()).run();
			expect(() => t.db.insert(recordings).values(newRecording()).run()).toThrow(
				ACTIVE_VIDEO_CONFLICT,
			);
		});

		it('未終了の録画がある動画は予約できない', () => {
			t.db
				.insert(recordings)
				.values(newRecording({ status: 'recording' }))
				.run();
			expect(() => t.db.insert(schedules).values(newSchedule()).run()).toThrow(
				ACTIVE_VIDEO_CONFLICT,
			);
		});

		it('予約から生成する録画ジョブは、同じトランザクションで予約を dispatched にできる', () => {
			const schedule = newSchedule();
			t.db.insert(schedules).values(schedule).run();
			t.db.transaction((tx) => {
				tx.insert(recordings)
					.values(newRecording({ scheduleId: schedule.id }))
					.run();
				tx.update(schedules)
					.set({ status: 'dispatched' })
					.where(eq(schedules.id, schedule.id))
					.run();
			});
			expect(t.db.select().from(schedules).get()?.status).toBe('dispatched');
		});

		it('ジョブ生成済み（dispatched）の予約の録画が終われば、同じ動画を再登録できる', () => {
			const schedule = newSchedule({ status: 'dispatched' });
			t.db.insert(schedules).values(schedule).run();
			t.db
				.insert(recordings)
				.values(newRecording({ scheduleId: schedule.id, status: 'completed' }))
				.run();
			expect(() => t.db.insert(recordings).values(newRecording()).run()).not.toThrow();
		});

		it('別の録画が未終了なら、失敗した録画を queued に戻せない', () => {
			const failed = newRecording({ status: 'failed' });
			t.db.insert(recordings).values(failed).run();
			t.db
				.insert(recordings)
				.values(newRecording({ status: 'recording' }))
				.run();
			expect(() =>
				t.db.update(recordings).set({ status: 'queued' }).where(eq(recordings.id, failed.id)).run(),
			).toThrow(/UNIQUE/);
		});

		it('未実行の予約がある動画の失敗した録画は queued に戻せない', () => {
			const failed = newRecording({ status: 'failed' });
			t.db.insert(recordings).values(failed).run();
			t.db.insert(schedules).values(newSchedule()).run();
			expect(() =>
				t.db.update(recordings).set({ status: 'queued' }).where(eq(recordings.id, failed.id)).run(),
			).toThrow(ACTIVE_VIDEO_CONFLICT);
		});

		it('ジョブ生成済みの予約の録画が未終了なら、同じ動画は即時録画も予約もできない', () => {
			const schedule = newSchedule({ status: 'dispatched' });
			t.db.insert(schedules).values(schedule).run();
			t.db
				.insert(recordings)
				.values(newRecording({ scheduleId: schedule.id, status: 'recording' }))
				.run();
			let error: unknown;
			try {
				t.db.insert(recordings).values(newRecording()).run();
			} catch (e) {
				error = e;
			}
			expect(isActiveVideoConflict(error)).toBe(true);
			expect(() => t.db.insert(schedules).values(newSchedule()).run()).toThrow(
				ACTIVE_VIDEO_CONFLICT,
			);
		});

		it('予約に紐づく録画の schedule_id を外して重複を作れない', () => {
			const schedule = newSchedule();
			const recording = newRecording({ scheduleId: schedule.id });
			t.db.insert(schedules).values(schedule).run();
			t.db.insert(recordings).values(recording).run();
			expect(() =>
				t.db
					.update(recordings)
					.set({ scheduleId: null })
					.where(eq(recordings.id, recording.id))
					.run(),
			).toThrow(ACTIVE_VIDEO_CONFLICT);
		});

		it('video_id の書き換えで重複を作れない', () => {
			t.db
				.insert(schedules)
				.values(newSchedule({ videoId: 'aaaaaaaaaaa' }))
				.run();
			const recording = newRecording();
			t.db.insert(recordings).values(recording).run();
			expect(() =>
				t.db
					.update(recordings)
					.set({ videoId: 'aaaaaaaaaaa' })
					.where(eq(recordings.id, recording.id))
					.run(),
			).toThrow(ACTIVE_VIDEO_CONFLICT);
		});

		it('isActiveVideoConflict は部分一意制約の違反も重複として判定する', () => {
			t.db.insert(recordings).values(newRecording()).run();
			let error: unknown;
			try {
				t.db.insert(recordings).values(newRecording()).run();
			} catch (e) {
				error = e;
			}
			expect(isActiveVideoConflict(error)).toBe(true);
			expect(isActiveVideoConflict(new Error('other'))).toBe(false);
		});

		it('未終了の録画がある動画の取消済み予約を scheduled に戻せない', () => {
			const cancelled = newSchedule({ status: 'cancelled' });
			t.db.insert(schedules).values(cancelled).run();
			t.db
				.insert(recordings)
				.values(newRecording({ status: 'queued' }))
				.run();
			expect(() =>
				t.db
					.update(schedules)
					.set({ status: 'scheduled' })
					.where(eq(schedules.id, cancelled.id))
					.run(),
			).toThrow(ACTIVE_VIDEO_CONFLICT);
		});
	});
});

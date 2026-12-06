import { randomUUID } from 'node:crypto';
import type { SettingsResponse } from '@app/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { createApiToken } from '../../../src/auth/api-token';
import { events, recordings, settings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { evaluateCapacity } from '../../../src/storage/capacity';
import { createDependencyChecker } from '../../../src/system/dependencies';
import { createTailscaleChecker } from '../../../src/system/tailscale';
import { authenticatedHeaders } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

const GB = 1024 ** 3;

describe('システム・設定 API', () => {
	let t: ReturnType<typeof createTempDatabase>;
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream });

	let versionRuns = 0;

	beforeEach(() => {
		t = createTempDatabase();
		versionRuns = 0;
	});

	function createRecordingForTest(status: 'waiting' | 'recording') {
		const now = new Date();
		t.db
			.insert(recordings)
			.values({
				id: randomUUID(),
				videoId: 'systemTest2',
				sourceUrl: 'https://www.youtube.com/watch?v=systemTest2',
				status,
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endType: 'stream_end',
				notificationEnabled: false,
				requestedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
	}

	afterEach(() => {
		t.dispose();
	});

	/** 模擬の CLI 出力で Tailscale の状態を返す（実際の tailscale は呼ばない） */
	function fakeTailscale() {
		return createTailscaleChecker({
			port: 3100,
			exists: (file) => file === '/opt/homebrew/bin/tailscale',
			run: async (_file, args) =>
				args[0] === 'status'
					? {
							ok: true,
							stdout: JSON.stringify({
								BackendState: 'Running',
								AuthURL: 'https://login.tailscale.com/a/AUTHSECRET',
								TailscaleIPs: ['100.64.0.9'],
								Self: { DNSName: 'mac.example.ts.net.' },
							}),
						}
					: {
							ok: true,
							stdout: JSON.stringify({
								Web: {
									'mac.example.ts.net:443': {
										Handlers: { '/': { Proxy: 'http://127.0.0.1:3100' } },
									},
								},
							}),
						},
		});
	}

	function setup(options: { storage?: boolean } = {}) {
		return createApp({
			tailscale: fakeTailscale(),
			db: t.db,
			logger,
			appVersion: '0.1.0',
			startedAt: new Date(Date.now() - 90_000),
			storageRoot: '/Users/example/Movies/YouTubeLiveRecorder',
			storage:
				options.storage === false
					? undefined
					: {
							current: () =>
								evaluateCapacity({
									freeBytes: 50 * GB,
									minimumFreeBytes: 10 * GB,
									workingBytes: GB,
								}),
						},
			dependencies: createDependencyChecker({
				paths: { 'yt-dlp': '/opt/homebrew/bin/yt-dlp', ffmpeg: '/usr/local/bin/ffmpeg' },
				realPath: (file) =>
					file === '/usr/local/bin/ffmpeg'
						? '/Users/me/bin/ffmpeg-static'
						: '/opt/homebrew/Cellar/yt-dlp/2026.11.30/libexec/bin/yt-dlp',
				runVersion: async (file) => {
					versionRuns += 1;
					return file.endsWith('yt-dlp')
						? '2026.11.30\n'
						: 'ffmpeg version 7.1 Copyright (c) 2000-2024 the FFmpeg developers\nconfiguration: --enable-gpl\n';
				},
			}),
			readOnlySettings: { server_host: '127.0.0.1', server_port: 3100 },
		});
	}

	async function request(
		app: ReturnType<typeof setup>,
		method: string,
		url: string,
		body?: unknown,
		auth = true,
	) {
		const headers: Record<string, string> = auth ? { ...authenticatedHeaders(t.db) } : {};
		if (body !== undefined) headers['Content-Type'] = 'application/json';
		const res = await app.request(url, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		// biome-ignore lint/suspicious/noExplicitAny: テストで応答の形を自由に確かめる
		return { status: res.status, body: (await res.json()) as any };
	}

	describe('GET /health', () => {
		it('認証なしで応答し、稼働状態だけを返す', async () => {
			const res = await request(setup(), 'GET', '/api/v1/health', undefined, false);
			expect(res).toEqual({ status: 200, body: { status: 'ok' } });
		});

		it('Tailscale の状態や Tailnet 名を含めない', async () => {
			const res = await setup().request('/api/v1/health');
			const text = await res.text();
			expect(text).not.toMatch(/tailscale|ts\.net|Running/i);
		});
	});

	describe('GET /system', () => {
		it('認証が必要', async () => {
			const res = await request(setup(), 'GET', '/api/v1/system', undefined, false);
			expect(res.status).toBe(401);
		});

		it('バージョン・サーバー時刻・タイムゾーン・稼働時間・実行中の録画数を返す', async () => {
			const now = new Date();
			t.db
				.insert(recordings)
				.values({
					id: randomUUID(),
					videoId: 'systemTest1',
					sourceUrl: 'https://www.youtube.com/watch?v=systemTest1',
					status: 'recording',
					requestedQuality: '1080p',
					liveFromStart: true,
					waitForLive: false,
					endType: 'stream_end',
					notificationEnabled: false,
					requestedAt: now,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			const res = await request(setup(), 'GET', '/api/v1/system');
			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({
				version: '0.1.0',
				timezone: 'Asia/Tokyo',
				activeRecordings: 1,
				serverTime: expect.any(String),
			});
			expect(res.body.uptimeSeconds).toBeGreaterThanOrEqual(90);
		});

		it('Tailscale の接続・Serve・Funnel の状態と設定コマンドを返し、CLI の出力はそのまま返さない', async () => {
			const res = await request(setup(), 'GET', '/api/v1/system');
			expect(res.status).toBe(200);
			expect(res.body.tailscale).toEqual({
				state: 'connected',
				backendState: 'Running',
				cliFound: true,
				serve: 'configured',
				funnel: 'off',
				dnsName: 'mac.example.ts.net',
				serveCommand: 'tailscale serve --bg 3100',
				checkedAt: expect.any(String),
			});
			expect(JSON.stringify(res.body)).not.toMatch(/AUTHSECRET|100\.64\.0\.9/);
		});

		it('公開オリジン（YTLR_PUBLIC_ORIGIN）を設定しているかを返す', async () => {
			const unset = await request(setup(), 'GET', '/api/v1/system');
			expect(unset.body.publicOriginConfigured).toBe(false);
			const configured = createApp({
				db: t.db,
				logger,
				allowedOrigins: ['https://mac.example.ts.net'],
			});
			const res = await configured.request('/api/v1/system', {
				headers: { ...authenticatedHeaders(t.db), Origin: 'https://mac.example.ts.net' },
			});
			expect(res.status).toBe(200);
			expect(
				((await res.json()) as { publicOriginConfigured: boolean }).publicOriginConfigured,
			).toBe(true);
		});

		it('API トークン（Bearer）では、すべてのスコープがあっても拒否し、Tailscale の状態を返さない', async () => {
			const { token } = createApiToken(t.db, {
				name: 'iPhone',
				scopes: ['recordings:create', 'recordings:read', 'schedules:create', 'schedules:read'],
				expiresInDays: 30,
			});
			const res = await setup().request('/api/v1/system', {
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(res.status).toBe(403);
			const text = await res.text();
			expect(text).toContain('INSUFFICIENT_SCOPE');
			expect(text).not.toMatch(/ts\.net|tailscale/i);
		});

		it('Tailscale の CLI が無ければ不明として返し、応答は失敗にしない', async () => {
			const app = createApp({
				db: t.db,
				logger,
				tailscale: createTailscaleChecker({ port: 3100, exists: () => false }),
			});
			const res = await request(app as ReturnType<typeof setup>, 'GET', '/api/v1/system');
			expect(res.status).toBe(200);
			expect(res.body.tailscale).toMatchObject({ state: 'unknown', cliFound: false });
		});
	});

	describe('GET /system/storage', () => {
		it('保存先と空き容量を返す', async () => {
			const res = await request(setup(), 'GET', '/api/v1/system/storage');
			expect(res.status).toBe(200);
			expect(res.body).toEqual({
				root: '/Users/example/Movies/YouTubeLiveRecorder',
				freeBytes: 50 * GB,
				minimumFreeBytes: 10 * GB,
				requiredBytes: 11 * GB,
				workingBytes: GB,
				canStartRecording: true,
				belowMinimum: false,
			});
		});

		it('容量の監視が無ければ 503 を返す', async () => {
			const res = await request(setup({ storage: false }), 'GET', '/api/v1/system/storage');
			expect(res.status).toBe(503);
		});
	});

	describe('GET /system/dependencies', () => {
		it('yt-dlp・FFmpeg・FFprobe のパスとバージョンだけを返す', async () => {
			const res = await request(setup(), 'GET', '/api/v1/system/dependencies');
			expect(res.status).toBe(200);
			expect(res.body.items).toEqual([
				{
					name: 'yt-dlp',
					path: '/opt/homebrew/bin/yt-dlp',
					version: '2026.11.30',
					status: 'available',
					managedBy: 'homebrew',
					updateCommand: 'brew upgrade yt-dlp',
				},
				{
					name: 'ffmpeg',
					path: '/usr/local/bin/ffmpeg',
					version: '7.1',
					status: 'available',
					managedBy: 'other',
					updateCommand: null,
				},
				{
					name: 'ffprobe',
					path: null,
					version: null,
					status: 'not_configured',
					managedBy: null,
					updateCommand: null,
				},
			]);
			expect(res.body.updateAllowed).toBe(true);
			expect(typeof res.body.checkedAt).toBe('string');
			// ビルド構成など、出力の残りは返さない
			expect(JSON.stringify(res.body)).not.toContain('configuration');
		});

		it('結果を使い回し、refresh=true なら確かめ直す', async () => {
			const app = setup();
			await request(app, 'GET', '/api/v1/system/dependencies');
			const first = versionRuns;
			await request(app, 'GET', '/api/v1/system/dependencies');
			expect(versionRuns).toBe(first);
			await request(app, 'GET', '/api/v1/system/dependencies?refresh=true');
			expect(versionRuns).toBe(first * 2);
		});

		it('録画中（待機・起動中を含む）は更新してよいとしない', async () => {
			const app = setup();
			createRecordingForTest('waiting');
			const res = await request(app, 'GET', '/api/v1/system/dependencies');
			expect(res.body.updateAllowed).toBe(false);
		});
	});

	describe('GET / PATCH /settings', () => {
		it('§19 の既定値と、変更できない設定の実際の値を返す', async () => {
			const res = await request(setup(), 'GET', '/api/v1/settings');
			const body = res.body as SettingsResponse;
			expect(res.status).toBe(200);
			expect(body.settings).toMatchObject({
				timezone: 'Asia/Tokyo',
				server_host: '127.0.0.1',
				server_port: 3100,
				default_quality: '1080p',
				max_concurrent_recordings: 3,
				max_recording_duration: 24 * 60 * 60,
				minimum_free_disk: 10 * GB,
				session_expiration: 30,
			});
			expect(body.readOnly).toEqual(['server_host', 'server_port']);
		});

		it('変更した設定を保存し、変更したことをイベントに残す', async () => {
			const app = setup();
			const res = await request(app, 'PATCH', '/api/v1/settings', {
				max_concurrent_recordings: 2,
				default_quality: '720p',
				prevent_sleep_on_ac: 'recording_only',
			});
			expect(res.status).toBe(200);
			expect((res.body as SettingsResponse).settings).toMatchObject({
				max_concurrent_recordings: 2,
				default_quality: '720p',
				prevent_sleep_on_ac: 'recording_only',
			});
			const again = await request(app, 'GET', '/api/v1/settings');
			expect((again.body as SettingsResponse).settings.max_concurrent_recordings).toBe(2);
			const updated = t.db
				.select()
				.from(events)
				.all()
				.filter((e) => e.eventType === 'settings.updated');
			expect(updated).toHaveLength(1);
			expect(JSON.parse(updated[0]?.payload ?? '{}').keys.sort()).toEqual(
				['default_quality', 'max_concurrent_recordings', 'prevent_sleep_on_ac'].sort(),
			);
		});

		it('既定値に戻した項目は保存せず、タイムゾーン名は正規の表記にする', async () => {
			const app = setup();
			await request(app, 'PATCH', '/api/v1/settings', { retry_max_attempts: 5 });
			expect(t.db.select().from(settings).all()).toHaveLength(1);
			await request(app, 'PATCH', '/api/v1/settings', { retry_max_attempts: 3 });
			expect(t.db.select().from(settings).all()).toHaveLength(0);
			const res = await request(app, 'PATCH', '/api/v1/settings', { timezone: 'asia/tokyo' });
			expect(res.status).toBe(200);
			expect(t.db.select().from(settings).all()).toHaveLength(0);
			const utc = await request(app, 'PATCH', '/api/v1/settings', { timezone: 'UTC' });
			expect((utc.body as SettingsResponse).settings.timezone).toBe('UTC');
			const offset = await request(app, 'PATCH', '/api/v1/settings', { timezone: '+09:00' });
			expect(offset.status).toBe(400);
		});

		it('server_host などのネットワーク設定は変更できない', async () => {
			const app = setup();
			for (const body of [{ server_host: '0.0.0.0' }, { server_port: 80, timezone: 'UTC' }]) {
				const res = await request(app, 'PATCH', '/api/v1/settings', body);
				expect(res.status).toBe(400);
				expect(res.body.error.code).toBe('SETTING_NOT_EDITABLE');
			}
			const current = await request(app, 'GET', '/api/v1/settings');
			expect((current.body as SettingsResponse).settings).toMatchObject({
				server_host: '127.0.0.1',
				timezone: 'Asia/Tokyo',
			});
			expect(t.db.select().from(settings).all()).toHaveLength(0);
		});

		it('保存先の許可ルートなど、設定項目に無いものや正しくない値は 400 を返す', async () => {
			const app = setup();
			for (const body of [
				{ storage_root: '/' },
				{ allowed_roots: ['/'] },
				{ max_concurrent_recordings: 0 },
				{ timezone: 'Mars/Olympus' },
				{ default_end_condition: 'end_at' },
				{ minimum_free_disk: '10GB' },
				{},
				[],
			]) {
				const res = await request(app, 'PATCH', '/api/v1/settings', body);
				expect(res.status, JSON.stringify(body)).toBe(400);
				expect(res.body.error.code).toBe('VALIDATION_ERROR');
			}
			expect(t.db.select().from(settings).all()).toHaveLength(0);
		});

		it('リトライの最大待機時間が初回より短くなる変更は 400 を返す', async () => {
			const res = await request(setup(), 'PATCH', '/api/v1/settings', {
				retry_initial_delay: 300,
			});
			expect(res.status).toBe(400);
		});

		it('DB に壊れた値が残っていれば既定値を使う', async () => {
			t.db
				.insert(settings)
				.values([
					{ key: 'max_concurrent_recordings', value: '"many"', updatedAt: new Date() },
					{ key: 'retry_max_attempts', value: '{', updatedAt: new Date() },
					{ key: 'server_host', value: '"0.0.0.0"', updatedAt: new Date() },
				])
				.run();
			const res = await request(setup(), 'GET', '/api/v1/settings');
			expect((res.body as SettingsResponse).settings).toMatchObject({
				max_concurrent_recordings: 3,
				retry_max_attempts: 3,
				server_host: '127.0.0.1',
			});
		});
	});
});

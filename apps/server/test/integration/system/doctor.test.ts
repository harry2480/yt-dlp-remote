import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSession } from '../../../src/auth/session';
import { resolveServerConfig } from '../../../src/config/server-config';
import { openDatabaseReadOnly } from '../../../src/database/client';
import { settings } from '../../../src/database/schema';
import type { DependencyChecker } from '../../../src/system/dependencies';
import { type DoctorDeps, formatReport, runDoctor } from '../../../src/system/doctor';
import { createTempDatabase } from '../../helpers/temp-database';

const SECRETS = {
	authUrl: 'https://login.tailscale.com/a/AUTHSECRET123',
	launchEnv: 'LAUNCHD_ENV_SECRET_456',
	passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$PASSWORDHASHSECRET',
	webhook: 'https://discord.com/api/webhooks/1/WEBHOOKSECRET789',
};

describe('診断（doctor）', () => {
	let database: ReturnType<typeof createTempDatabase>;
	let sessionToken: string;

	beforeEach(() => {
		database = createTempDatabase();
		// 機密情報を DB に置いておき、診断結果に出ないことを確かめる
		database.db
			.insert(settings)
			.values([
				{
					key: 'auth.admin_password_hash',
					value: JSON.stringify(SECRETS.passwordHash),
					updatedAt: new Date(),
				},
				{
					key: 'discord_webhook_url',
					value: JSON.stringify(SECRETS.webhook),
					updatedAt: new Date(),
				},
			])
			.run();
		sessionToken = createSession(database.db).token;
	});

	afterEach(() => {
		database.dispose();
	});

	function makeDeps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
		const storageRoot = path.join(database.dir, 'recordings-root');
		mkdirSync(storageRoot, { recursive: true });
		const config = resolveServerConfig(
			{
				YTLR_DATA_DIR: path.join(database.dir, 'data'),
				YTLR_RECORDINGS_DIR: storageRoot,
				YTLR_PORT: '3999',
				YTLR_YTDLP_PATH: '/opt/test/yt-dlp',
				YTLR_FFMPEG_PATH: '/opt/test/ffmpeg',
				YTLR_FFPROBE_PATH: '/opt/test/ffprobe',
			},
			() => false,
		);
		const dependencies: DependencyChecker = {
			check: async () => ({
				at: 0,
				items: [
					{
						name: 'yt-dlp',
						path: '/opt/test/yt-dlp',
						version: '2026.08.19',
						status: 'available',
						managedBy: null,
						updateCommand: null,
					},
					{
						name: 'ffmpeg',
						path: '/opt/test/ffmpeg',
						version: '8.1',
						status: 'available',
						managedBy: null,
						updateCommand: null,
					},
					{
						name: 'ffprobe',
						path: '/opt/test/ffprobe',
						version: '8.1',
						status: 'available',
						managedBy: null,
						updateCommand: null,
					},
				],
			}),
		};
		const home = path.join(database.dir, 'home');
		const plist = path.join(
			home,
			'Library',
			'LaunchAgents',
			'com.local.youtube-live-recorder.plist',
		);
		return {
			config,
			nodeVersion: 'v26.1.0',
			dependencies,
			run: async (file, args) => {
				if (file.endsWith('tailscale') && args[0] === 'status') {
					return {
						ok: true,
						stdout: JSON.stringify({
							BackendState: 'Running',
							AuthURL: SECRETS.authUrl,
							TailscaleIPs: ['100.64.0.1'],
						}),
					};
				}
				if (file.endsWith('tailscale') && args[0] === 'serve') {
					return {
						ok: true,
						stdout: JSON.stringify({
							Web: { 'mac.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3999' } } } },
						}),
					};
				}
				if (file === '/bin/launchctl') {
					return {
						ok: true,
						stdout: `state = running\npid = 4321\nenvironment = {\n\tTOKEN => ${SECRETS.launchEnv}\n}\n`,
					};
				}
				if (file === '/bin/ps')
					return { ok: true, stdout: '  100 /usr/bin/caffeinate -i -w 4321\n' };
				return { ok: false, stdout: '' };
			},
			fetchHealth: async () => 200,
			openDatabase: () => openDatabaseReadOnly(path.join(database.dir, 'test.sqlite')),
			volumeStats: () => ({ totalBytes: 500 * 1024 ** 3, freeBytes: 200 * 1024 ** 3 }),
			writable: () => true,
			exists: (file) =>
				file === storageRoot || file === '/usr/local/bin/tailscale' || file === plist,
			readPowerSource: async () => ({ onBattery: false, batteryPercent: null }),
			runningServers: async () => ({ pids: [4321], uncertain: false }),
			uid: 501,
			home,
			...overrides,
		};
	}

	it('すべて正常なら、全項目を OK と表示する', async () => {
		const results = await runDoctor(makeDeps());
		expect(results.map((result) => [result.label, result.status])).toEqual([
			['Node.js', 'ok'],
			['yt-dlp', 'ok'],
			['FFmpeg', 'ok'],
			['FFprobe', 'ok'],
			['SQLite', 'ok'],
			['保存先の書き込み権限', 'ok'],
			['ディスク空き容量', 'ok'],
			['Tailscale', 'ok'],
			['Tailscale Serve', 'ok'],
			['Web サーバー', 'ok'],
			['LaunchAgent', 'ok'],
			['スリープ防止', 'ok'],
		]);
	});

	it('診断結果にトークン・パスワード・Webhook URL を含めない', async () => {
		const report = formatReport(await runDoctor(makeDeps()));
		for (const secret of [...Object.values(SECRETS), sessionToken]) {
			expect(report).not.toContain(secret);
		}
		expect(report).not.toContain('100.64.0.1');
	});

	it('失敗した項目には対処の案内を付ける', async () => {
		const results = await runDoctor(
			makeDeps({
				nodeVersion: 'v20.0.0',
				dependencies: {
					check: async () => ({
						at: 0,
						items: [
							{
								name: 'yt-dlp',
								path: null,
								version: null,
								status: 'not_configured',
								managedBy: null,
								updateCommand: null,
							},
							{
								name: 'ffmpeg',
								path: '/opt/test/ffmpeg',
								version: null,
								status: 'unavailable',
								managedBy: null,
								updateCommand: null,
							},
							{
								name: 'ffprobe',
								path: '/opt/test/ffprobe',
								version: '8.1',
								status: 'available',
								managedBy: null,
								updateCommand: null,
							},
						],
					}),
				},
				fetchHealth: async () => null,
				writable: () => false,
				volumeStats: () => ({ totalBytes: 500 * 1024 ** 3, freeBytes: 1024 ** 3 }),
				run: async (file) =>
					file.endsWith('tailscale')
						? { ok: true, stdout: JSON.stringify({ BackendState: 'NeedsLogin' }) }
						: { ok: false, stdout: '' },
			}),
		);
		const failed = results.filter((result) => result.status === 'fail');
		expect(failed.map((result) => result.label)).toEqual([
			'Node.js',
			'yt-dlp',
			'FFmpeg',
			'保存先の書き込み権限',
			'ディスク空き容量',
			'Tailscale',
			'Web サーバー',
			'LaunchAgent',
		]);
		for (const result of failed) expect(result.hint).toEqual(expect.any(String));
		expect(formatReport(results)).toContain('対処: brew install yt-dlp');
	});

	it('DB が無ければ SQLite を失敗にし、DB を使う項目は省略して続ける', async () => {
		const results = await runDoctor(makeDeps({ openDatabase: () => null }));
		expect(results.find((result) => result.label === 'SQLite')).toMatchObject({
			status: 'fail',
			hint: expect.any(String),
		});
		expect(results.find((result) => result.label === 'スリープ防止')?.status).toBe('skip');
		expect(results).toHaveLength(12);
		// DB を読めなくても、既定の最低空き容量（10 GB）で空き容量を判定する
		const low = await runDoctor(
			makeDeps({
				openDatabase: () => null,
				volumeStats: () => ({ totalBytes: 500 * 1024 ** 3, freeBytes: 1024 ** 3 }),
			}),
		);
		expect(low.find((result) => result.label === 'ディスク空き容量')?.status).toBe('fail');
	});

	it('サーバーが止まっていればスリープ防止は省略し、防ぐべきなのに防いでいなければ注意にする', async () => {
		const stopped = await runDoctor(
			makeDeps({ runningServers: async () => ({ pids: [], uncertain: false }) }),
		);
		expect(stopped.find((result) => result.label === 'スリープ防止')?.status).toBe('skip');
		const unknown = await runDoctor(
			makeDeps({ runningServers: async () => ({ pids: [], uncertain: true }) }),
		);
		expect(unknown.find((result) => result.label === 'スリープ防止')?.status).toBe('warn');

		const base = makeDeps();
		const missing = await runDoctor({
			...base,
			// caffeinate が動いていない
			run: (file, args) =>
				file === '/bin/ps' ? Promise.resolve({ ok: true, stdout: '' }) : base.run(file, args),
		});
		expect(missing.find((result) => result.label === 'スリープ防止')).toMatchObject({
			status: 'warn',
			hint: expect.any(String),
		});
	});

	it('一つの項目で例外が起きても、ほかの項目の診断を続ける', async () => {
		const results = await runDoctor(
			makeDeps({
				volumeStats: () => {
					throw new Error('statfs failed');
				},
			}),
		);
		expect(results.find((result) => result.label === 'ディスク空き容量')).toMatchObject({
			status: 'fail',
			hint: expect.any(String),
		});
		expect(results.find((result) => result.label === 'Web サーバー')?.status).toBe('ok');
	});
});

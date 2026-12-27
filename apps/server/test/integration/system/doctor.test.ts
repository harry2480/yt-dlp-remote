import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSession } from '../../../src/auth/session';
import { resolveServerConfig } from '../../../src/config/server-config';
import { openDatabaseReadOnly } from '../../../src/database/client';
import { settings } from '../../../src/database/schema';
import { resolveLogDirectories } from '../../../src/logging/log-files';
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
				LIVEKEEPER_DATA_DIR: path.join(database.dir, 'data'),
				LIVEKEEPER_RECORDINGS_DIR: storageRoot,
				LIVEKEEPER_PORT: '3999',
				LIVEKEEPER_YTDLP_PATH: '/opt/test/yt-dlp',
				LIVEKEEPER_FFMPEG_PATH: '/opt/test/ffmpeg',
				LIVEKEEPER_FFPROBE_PATH: '/opt/test/ffprobe',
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
		const plist = path.join(home, 'Library', 'LaunchAgents', 'com.local.livekeeper.plist');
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
							Self: { DNSName: 'secret-mac.tailnet-name.ts.net.' },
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
				if (file === '/bin/ps' && args.includes('uid=')) return { ok: true, stdout: '  501\n' };
				if (file === '/bin/ps')
					return { ok: true, stdout: '  100 /usr/bin/caffeinate -i -w 4321\n' };
				return { ok: false, stdout: '' };
			},
			fetchHealth: async () => 200,
			openDatabase: () => openDatabaseReadOnly(path.join(database.dir, 'test.sqlite')),
			volumeStats: () => ({ totalBytes: 500 * 1024 ** 3, freeBytes: 200 * 1024 ** 3 }),
			writable: () => true,
			ownerUid: () => 501,
			logDirectories: resolveLogDirectories({
				LIVEKEEPER_LOG_DIR: path.join(database.dir, 'logs'),
			}),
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
			['Tailscale Funnel', 'ok'],
			['Web サーバー', 'ok'],
			['LaunchAgent', 'ok'],
			['実行ユーザー', 'ok'],
			['スリープ防止', 'ok'],
		]);
	});

	it('診断結果にトークン・パスワード・Webhook URL を含めない', async () => {
		const report = formatReport(await runDoctor(makeDeps()));
		for (const secret of [...Object.values(SECRETS), sessionToken]) {
			expect(report).not.toContain(secret);
		}
		expect(report).not.toContain('100.64.0.1');
		// Tailnet 上の名前はログイン後の API に限り、診断結果には出さない
		expect(report).not.toContain('tailnet-name');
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
		expect(results).toHaveLength(14);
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

	it('Serve が未設定ならコマンドを案内し、Funnel が有効なら失敗にする', async () => {
		const base = makeDeps();
		const withServe = (stdout: string) =>
			runDoctor({
				...base,
				run: (file, args, env) =>
					file.endsWith('tailscale') && args[0] === 'serve'
						? Promise.resolve({ ok: true, stdout })
						: base.run(file, args, env),
			});
		const unset = await withServe('{}');
		expect(unset.find((result) => result.label === 'Tailscale Serve')).toMatchObject({
			status: 'warn',
			hint: expect.stringContaining('tailscale serve --bg 3999'),
		});
		expect(unset.find((result) => result.label === 'Tailscale Funnel')?.status).toBe('ok');

		const funnel = await withServe(
			JSON.stringify({
				Web: { 'mac.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3999' } } } },
				AllowFunnel: { 'mac.ts.net:443': true },
			}),
		);
		expect(funnel.find((result) => result.label === 'Tailscale Funnel')).toMatchObject({
			status: 'fail',
			hint: expect.any(String),
		});
	});

	it('Tailscale の CLI が無い・失敗しても、ほかの項目の診断を続ける', async () => {
		const base = makeDeps();
		const missing = await runDoctor({
			...base,
			exists: (file) => !file.endsWith('tailscale') && base.exists(file),
		});
		expect(missing.find((result) => result.label === 'Tailscale')).toMatchObject({
			status: 'fail',
			detail: '見つかりません',
		});
		const failing = await runDoctor({
			...base,
			run: (file, args, env) =>
				file.endsWith('tailscale')
					? Promise.resolve({ ok: false, stdout: '' })
					: base.run(file, args, env),
		});
		expect(failing.find((result) => result.label === 'Tailscale')?.detail).toBe('状態を読めません');
		expect(failing.find((result) => result.label === 'Web サーバー')?.status).toBe('ok');
	});

	it('サーバーが root で動いている・データが別のユーザーの所有なら、実行ユーザーを失敗にする', async () => {
		const base = makeDeps();
		const rootServer = await runDoctor({
			...base,
			run: (file, args, env) =>
				file === '/bin/ps' && args.includes('uid=')
					? Promise.resolve({ ok: true, stdout: '    0\n' })
					: base.run(file, args, env),
		});
		expect(rootServer.find((result) => result.label === '実行ユーザー')).toMatchObject({
			status: 'fail',
			detail: 'サーバーが root 権限で動いています',
			hint: expect.stringContaining('sudo を付けない'),
		});

		const { paths } = base.config;
		const logs = base.logDirectories;
		for (const owned of [
			paths.dataRoot,
			path.dirname(paths.databaseFile),
			paths.databaseFile,
			paths.backupsDirectory,
			paths.runtimeDirectory,
			logs.root,
			logs.application,
			logs.recordings,
		]) {
			const rootOwned = await runDoctor({
				...base,
				exists: (file) => file === owned || base.exists(file),
				ownerUid: (file) => (file === owned ? 0 : 501),
			});
			const result = rootOwned.find((item) => item.label === '実行ユーザー');
			expect(result, owned).toMatchObject({
				status: 'fail',
				detail: expect.stringContaining(owned),
				hint: expect.stringContaining(`chown -R "$(id -un)" '${owned}'`),
			});
		}
		// 空白や単一引用符を含むパスも、貼り付けたときに 1 つの引数になるように囲む
		const spaced = `${logs.root}/Application Support/it's`;
		const quoted = await runDoctor({
			...base,
			logDirectories: { ...logs, root: spaced },
			exists: (file) => file === spaced || base.exists(file),
			ownerUid: (file) => (file === spaced ? 0 : 501),
		});
		expect(quoted.find((item) => item.label === '実行ユーザー')?.hint).toContain(
			`'${logs.root}/Application Support/it'\\''s'`,
		);
		// 存在しないパスや、自分の所有のものは問題にしない
		const own = await runDoctor({
			...base,
			exists: (file) => file === paths.runtimeDirectory || base.exists(file),
		});
		expect(own.find((result) => result.label === '実行ユーザー')?.status).toBe('ok');

		const stopped = await runDoctor(
			makeDeps({ runningServers: async () => ({ pids: [], uncertain: false }) }),
		);
		expect(stopped.find((result) => result.label === '実行ユーザー')?.status).toBe('ok');
		const unreadable = await runDoctor({
			...base,
			run: (file, args, env) =>
				file === '/bin/ps' && args.includes('uid=')
					? Promise.resolve({ ok: false, stdout: '' })
					: base.run(file, args, env),
		});
		expect(unreadable.find((result) => result.label === '実行ユーザー')?.status).toBe('warn');
	});

	it('FFprobe が FFmpeg と別のディレクトリにあれば、注意にして同じディレクトリに置くよう案内する', async () => {
		const base = makeDeps();
		expect(
			(await runDoctor(base)).find((result) => result.label === 'FFmpeg と FFprobe の場所'),
		).toBeUndefined();
		const results = await runDoctor({
			...base,
			config: {
				...base.config,
				executables: { ...base.config.executables, ffprobe: '/opt/other/ffprobe' },
			},
		});
		expect(results.find((result) => result.label === 'FFmpeg と FFprobe の場所')).toMatchObject({
			status: 'warn',
			hint: expect.stringContaining('同じディレクトリ'),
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

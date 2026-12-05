import { describe, expect, it } from 'vitest';
import {
	createTailscaleChecker,
	funnelEnabled,
	inspectTailscale,
	parseBackendState,
	parseDnsName,
	serveTargetsPort,
	startupGuidance,
} from './tailscale';

const CLI = '/usr/local/bin/tailscale';

/** CLI の出力を模擬する。実際の tailscale は呼ばない */
function fakeRun(outputs: { status?: string; serve?: string; serveOk?: boolean }) {
	const calls: string[][] = [];
	const run = async (_file: string, args: string[]) => {
		calls.push(args);
		if (args[0] === 'status') return { ok: true, stdout: outputs.status ?? '' };
		if (args[0] === 'serve') return { ok: outputs.serveOk ?? true, stdout: outputs.serve ?? '' };
		return { ok: false, stdout: '' };
	};
	return { run, calls };
}

const RUNNING = JSON.stringify({
	BackendState: 'Running',
	AuthURL: 'https://login.tailscale.com/a/SECRET',
	TailscaleIPs: ['100.64.0.1'],
	Self: { DNSName: 'Mac.Example.ts.net.' },
});

const SERVE_3000 = JSON.stringify({
	TCP: { '443': { HTTPS: true } },
	Web: { 'mac.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
});

describe('Tailscale の出力の解析', () => {
	it('接続状態の名前だけを取り出し、想定外の値は読まない', () => {
		expect(parseBackendState(RUNNING)).toBe('Running');
		expect(parseBackendState(JSON.stringify({ BackendState: 'NeedsLogin' }))).toBe('NeedsLogin');
		expect(parseBackendState(JSON.stringify({ BackendState: 'Running; rm -rf /' }))).toBeNull();
		expect(parseBackendState('壊れた出力')).toBeNull();
		expect(parseBackendState('[]')).toBeNull();
	});

	it('Tailnet 上の名前を小文字で、末尾の . を除いて取り出す', () => {
		expect(parseDnsName(RUNNING)).toBe('mac.example.ts.net');
		expect(parseDnsName(JSON.stringify({ Self: { DNSName: '<script>' } }))).toBeNull();
		expect(parseDnsName(JSON.stringify({ Self: {} }))).toBeNull();
		expect(parseDnsName('壊れた出力')).toBeNull();
	});

	it('Tailscale Serve の設定から、このポートへの転送を見つける', () => {
		expect(serveTargetsPort(SERVE_3000, 3000)).toBe(true);
		expect(serveTargetsPort(SERVE_3000, 3001)).toBe(false);
		expect(serveTargetsPort('{}', 3000)).toBe(false);
		expect(serveTargetsPort('壊れた出力', 3000)).toBe(false);
		const bare = JSON.stringify({ Web: { 'a:443': { Handlers: { '/': { Proxy: '3000' } } } } });
		expect(serveTargetsPort(bare, 3000)).toBe(true);
		// --bg を付けずに動かした設定（Foreground）の中の転送も見つける
		const foreground = JSON.stringify({ Foreground: { session1: JSON.parse(SERVE_3000) } });
		expect(serveTargetsPort(foreground, 3000)).toBe(true);
		expect(serveTargetsPort(foreground, 3001)).toBe(false);
	});

	it('AllowFunnel に true があれば Funnel が有効とみなす', () => {
		expect(funnelEnabled(SERVE_3000)).toBe(false);
		expect(funnelEnabled('{}')).toBe(false);
		expect(funnelEnabled(JSON.stringify({ AllowFunnel: { 'mac.ts.net:443': true } }))).toBe(true);
		expect(funnelEnabled(JSON.stringify({ AllowFunnel: { 'mac.ts.net:443': false } }))).toBe(false);
		expect(funnelEnabled(JSON.stringify({ AllowFunnel: 'yes' }))).toBeNull();
		// --bg を付けずに動かした設定（Foreground）の中の Funnel も見つける
		expect(
			funnelEnabled(
				JSON.stringify({ Foreground: { session1: { AllowFunnel: { 'mac.ts.net:443': true } } } }),
			),
		).toBe(true);
		expect(funnelEnabled(JSON.stringify({ Foreground: { session1: { TCP: {} } } }))).toBe(false);
		expect(funnelEnabled(JSON.stringify({ Foreground: { session1: 'x' } }))).toBeNull();
		expect(funnelEnabled('壊れた出力')).toBeNull();
	});
});

describe('Tailscale の状態確認', () => {
	it('CLI が無ければ不明とし、何も起動しない', async () => {
		const { run, calls } = fakeRun({});
		const status = await inspectTailscale({ port: 3000, exists: () => false, run });
		expect(status).toMatchObject({
			state: 'unknown',
			cliFound: false,
			serve: 'unknown',
			funnel: 'unknown',
			serveCommand: 'tailscale serve --bg 3000',
		});
		expect(calls).toEqual([]);
	});

	it('接続中なら Serve と Funnel を確かめる', async () => {
		const { run, calls } = fakeRun({ status: RUNNING, serve: SERVE_3000 });
		const status = await inspectTailscale({ port: 3000, exists: (f) => f === CLI, run });
		expect(status).toEqual({
			state: 'connected',
			backendState: 'Running',
			cliFound: true,
			serve: 'configured',
			funnel: 'off',
			dnsName: 'mac.example.ts.net',
			serveCommand: 'tailscale serve --bg 3000',
		});
		expect(calls).toEqual([
			['status', '--json'],
			['serve', 'status', '--json'],
		]);
		// 認証 URL や IP アドレスは返さない
		expect(JSON.stringify(status)).not.toMatch(/SECRET|100\.64/);
	});

	it('Serve の設定が空なら未設定、Funnel は使っていないとする', async () => {
		const { run } = fakeRun({ status: RUNNING, serve: '' });
		const status = await inspectTailscale({ port: 3000, exists: () => true, run });
		expect(status).toMatchObject({ serve: 'not_configured', funnel: 'off' });
	});

	it('Funnel が有効なら on を返す', async () => {
		const serve = JSON.stringify({ ...JSON.parse(SERVE_3000), AllowFunnel: { 'x:443': true } });
		const { run } = fakeRun({ status: RUNNING, serve });
		const status = await inspectTailscale({ port: 3000, exists: () => true, run });
		expect(status).toMatchObject({ serve: 'configured', funnel: 'on' });
	});

	it('ログインしていなければ未接続とし、Serve は確かめない', async () => {
		const { run, calls } = fakeRun({ status: JSON.stringify({ BackendState: 'NeedsLogin' }) });
		const status = await inspectTailscale({ port: 3000, exists: () => true, run });
		expect(status).toMatchObject({
			state: 'disconnected',
			backendState: 'NeedsLogin',
			serve: 'unknown',
			funnel: 'unknown',
			dnsName: null,
		});
		expect(calls).toHaveLength(1);
	});

	it('CLI の失敗や読めない出力は不明として扱う', async () => {
		const failing = fakeRun({ status: '' });
		expect(
			await inspectTailscale({ port: 3000, exists: () => true, run: failing.run }),
		).toMatchObject({ state: 'unknown', cliFound: true });
		const serveFailing = fakeRun({ status: RUNNING, serveOk: false });
		expect(
			await inspectTailscale({ port: 3000, exists: () => true, run: serveFailing.run }),
		).toMatchObject({ state: 'connected', serve: 'unknown', funnel: 'unknown' });
	});

	it('例外が起きても不明を返し、結果を一定時間使い回す', async () => {
		let now = 0;
		let runs = 0;
		const checker = createTailscaleChecker({
			port: 3000,
			exists: () => true,
			run: async () => {
				runs += 1;
				throw new Error('起動できません');
			},
			cacheMs: 30_000,
			now: () => now,
		});
		// CLI は見つかっているので、「CLI が見つかりません」とは表示しない
		expect(await checker.check()).toMatchObject({
			state: 'unknown',
			cliFound: true,
			checkedAt: new Date(0).toISOString(),
		});
		await checker.check();
		expect(runs).toBe(1);
		now = 30_000;
		await checker.check();
		expect(runs).toBe(2);
	});
});

describe('Tailscale の状態の使い回し', () => {
	it('期限が切れたら、確かめ直している間は前回の結果を返す', async () => {
		let now = 0;
		let state = 'Running';
		let release: () => void = () => {};
		const checker = createTailscaleChecker({
			port: 3000,
			exists: () => true,
			run: async (_file, args) => {
				if (args[0] !== 'status') return { ok: true, stdout: '{}' };
				if (state === 'Stopped') await new Promise<void>((resolve) => (release = resolve));
				return { ok: true, stdout: JSON.stringify({ BackendState: state }) };
			},
			cacheMs: 30_000,
			now: () => now,
		});
		expect((await checker.check()).state).toBe('connected');
		state = 'Stopped';
		now = 30_000;
		// 確かめ直しが終わっていなくても、待たずに前回の結果を返す
		expect((await checker.check()).state).toBe('connected');
		release();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect((await checker.check()).state).toBe('disconnected');
	});
});

describe('起動後の案内', () => {
	const base = {
		state: 'connected' as const,
		cliFound: true,
		serve: 'not_configured' as const,
		funnel: 'off' as const,
		serveCommand: 'tailscale serve --bg 3000',
	};

	it('Serve が未設定ならコマンドを案内する（実行はしない）', () => {
		expect(startupGuidance(base)).toMatchObject({
			level: 'info',
			message: expect.stringContaining('tailscale serve --bg 3000'),
		});
	});

	it('未接続・CLI が無いときもコマンドを案内する', () => {
		expect(
			startupGuidance({ ...base, state: 'unknown', cliFound: false, serve: 'unknown' }).message,
		).toMatch(/CLI が見つかりません.*tailscale serve --bg 3000/);
		expect(startupGuidance({ ...base, state: 'disconnected', serve: 'unknown' }).message).toContain(
			'接続していない',
		);
	});

	it('Funnel が有効なら警告する', () => {
		expect(startupGuidance({ ...base, serve: 'configured', funnel: 'on' })).toMatchObject({
			level: 'warn',
			errorCode: 'TAILSCALE_FUNNEL_ENABLED',
		});
	});

	it('Serve が設定済みなら、その旨だけを記録する', () => {
		expect(startupGuidance({ ...base, serve: 'configured' }).message).not.toContain(
			'tailscale serve',
		);
	});
});

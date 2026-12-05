import { describe, expect, it } from 'vitest';
import {
	checkNode,
	formatReport,
	hasCaffeinateFor,
	parseLaunchctlPrint,
	serveTargetsPort,
} from './doctor';

describe('診断', () => {
	it('Node.js は LTS（偶数・22 以降）を OK、奇数を注意、古い版を失敗にする', () => {
		expect(checkNode('v26.14.0').status).toBe('ok');
		expect(checkNode('v22.1.0').status).toBe('ok');
		expect(checkNode('v25.0.0').status).toBe('warn');
		expect(checkNode('v20.11.0')).toMatchObject({ status: 'fail', hint: expect.any(String) });
		expect(checkNode('不明')).toMatchObject({ status: 'fail', hint: expect.any(String) });
	});

	it('Tailscale Serve の設定から、このポートへの転送を見つける', () => {
		const output = JSON.stringify({
			TCP: { '443': { HTTPS: true } },
			Web: { 'mac.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
		});
		expect(serveTargetsPort(output, 3000)).toBe(true);
		expect(serveTargetsPort(output, 3001)).toBe(false);
		expect(serveTargetsPort('{}', 3000)).toBe(false);
		expect(serveTargetsPort('壊れた出力', 3000)).toBe(false);
	});

	it('launchctl print からは状態・PID・終了コードだけを読み、環境変数を読まない', () => {
		const output = [
			'gui/501/com.local.youtube-live-recorder = {',
			'\tstate = running',
			'\tpid = 4321',
			'\tlast exit code = (never exited)',
			'\tenvironment = {',
			'\t\tYTLR_SECRET => super-secret-token',
			'\t}',
			'}',
		].join('\n');
		expect(parseLaunchctlPrint(output)).toEqual({
			state: 'running',
			pid: 4321,
			lastExitCode: '(never exited)',
		});
		expect(
			parseLaunchctlPrint('\tstate = not running\n\tlast exit code = 78: EX_CONFIG\n'),
		).toEqual({
			state: 'not running',
			pid: null,
			lastExitCode: '78',
		});
	});

	it('サーバーの PID を見守る caffeinate だけを数える', () => {
		const ps = ['  100 /usr/bin/caffeinate -i -w 4321', '  200 /usr/bin/caffeinate -d'].join('\n');
		expect(hasCaffeinateFor(ps, [4321])).toBe(true);
		expect(hasCaffeinateFor(ps, [9999])).toBe(false);
	});

	it('失敗・注意の項目に対処を表示し、件数をまとめる', () => {
		const report = formatReport([
			{ label: 'Node.js', status: 'ok', detail: 'v26.0.0', hint: '表示しない' },
			{ label: 'yt-dlp', status: 'fail', detail: '見つかりません', hint: 'brew install yt-dlp' },
			{ label: 'LaunchAgent', status: 'warn', detail: '登録されていません', hint: '登録する' },
		]);
		expect(report).toContain('[失敗] yt-dlp: 見つかりません\n       対処: brew install yt-dlp');
		expect(report).toContain('対処: 登録する');
		expect(report).not.toContain('表示しない');
		expect(report).toContain('結果: OK 1 / 注意 1 / 失敗 1 / 省略 0');
	});

	it('表示の直前に、機密情報らしい文字列をマスキングする', () => {
		const report = formatReport([
			{
				label: '例',
				status: 'fail',
				detail: 'https://discord.com/api/webhooks/123/abcdefSECRET token=abc123',
			},
		]);
		expect(report).not.toContain('abcdefSECRET');
		expect(report).not.toContain('abc123');
	});
});

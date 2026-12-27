import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCommand } from '../../../src/system/run-command';
import { createTailscaleChecker } from '../../../src/system/tailscale';

/**
 * Tailscale の状態確認を、模擬の実行ファイル（シェルスクリプト）で確かめる。
 * 実際の tailscale は呼ばない。CLI の起動は spawn（shell: false）で、引数はそのまま渡る
 */
describe('Tailscale の状態確認（模擬の CLI）', () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), 'livekeeper-tailscale-'));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function fakeCli(script: string): string {
		const file = path.join(dir, 'tailscale');
		writeFileSync(file, `#!/bin/sh\n${script}\n`);
		chmodSync(file, 0o755);
		return file;
	}

	/** 決まった場所の代わりに模擬の CLI を起動する */
	function checkerFor(file: string) {
		return createTailscaleChecker({
			port: 3000,
			exists: (candidate) => candidate === '/usr/local/bin/tailscale',
			run: (_binary, args, env) => runCommand(file, args, { env, timeoutMs: 2_000 }),
		});
	}

	it('CLI として動かす環境変数を渡し、接続・Serve・Funnel を読む', async () => {
		const file = fakeCli(
			[
				// アプリ版の CLI として動かすための環境変数が渡っていなければ失敗する
				'[ "$TAILSCALE_BE_CLI" = "1" ] || exit 9',
				'if [ "$1" = "status" ]; then',
				`  echo '{"BackendState":"Running","Self":{"DNSName":"mac.example.ts.net."}}'`,
				'elif [ "$1 $2 $3" = "serve status --json" ]; then',
				`  echo '{"Web":{"mac.example.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3000"}}}}}'`,
				'else exit 2; fi',
			].join('\n'),
		);
		expect(await checkerFor(file).check()).toMatchObject({
			state: 'connected',
			serve: 'configured',
			funnel: 'off',
			dnsName: 'mac.example.ts.net',
		});
	});

	it('引数をシェルで解釈しない', async () => {
		const marker = path.join(dir, 'injected');
		const file = fakeCli('printf "%s" "$1"');
		const result = await runCommand(file, [`; touch ${marker}`], { timeoutMs: 2_000 });
		expect(result).toEqual({ ok: true, stdout: `; touch ${marker}` });
	});

	it('ログインしていなければ未接続（終了コードが 0 以外でも出力を読む）', async () => {
		const file = fakeCli(`echo '{"BackendState":"NeedsLogin"}'; exit 1`);
		expect(await checkerFor(file).check()).toMatchObject({
			state: 'disconnected',
			backendState: 'NeedsLogin',
		});
	});

	it('応答しない CLI は打ち切って不明とする', async () => {
		const file = fakeCli('sleep 5');
		const started = Date.now();
		const result = await runCommand(file, ['status', '--json'], { timeoutMs: 200 });
		expect(result.ok).toBe(false);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	it('出力が上限を超えたら打ち切って失敗とする', async () => {
		const file = fakeCli('head -c 4096 /dev/zero');
		expect(await runCommand(file, [], { timeoutMs: 2_000, maxBytes: 1024 })).toEqual({
			ok: false,
			stdout: '',
		});
		expect(await runCommand(file, [], { timeoutMs: 2_000, maxBytes: 8192 })).toMatchObject({
			ok: true,
		});
	});

	it('起動できない実行ファイルでも例外を投げず、不明とする', async () => {
		expect(await runCommand(path.join(dir, 'missing'), [], { timeoutMs: 1_000 })).toEqual({
			ok: false,
			stdout: '',
		});
		expect(await checkerFor(path.join(dir, 'missing')).check()).toMatchObject({
			state: 'unknown',
			cliFound: true,
		});
	});
});

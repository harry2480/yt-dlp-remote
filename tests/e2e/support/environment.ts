import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/**
 * E2E の実行環境（docs/testing.md §5.2）。playwright.config.ts とテストの両方から読む。
 * ポートと一時ディレクトリの場所は、設定を最初に読んだプロセス（Playwright の親プロセス）で決めて環境変数に置き、
 * ワーカーやサーバーの起動スクリプト（start-server.mjs）へ引き継ぐ。ディレクトリは起動スクリプトが作り、終了時に消す。
 */

/**
 * 127.0.0.1 で空いているポートを OS に選ばせる。別の worktree の E2E と同時に動かしてもぶつからないようにする。
 * 設定の読み込みは同期のため、子プロセスで一度待ち受けて番号だけを受け取る
 */
function findFreePort(): string {
	const script = `const s = require('node:net').createServer();
s.listen(0, '127.0.0.1', () => { process.stdout.write(String(s.address().port)); s.close(); });`;
	return execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }).trim();
}

process.env.LIVEKEEPER_E2E_PORT ??= findFreePort();
process.env.LIVEKEEPER_E2E_ROOT ??= path.join(
	os.tmpdir(),
	`livekeeper-e2e-${process.pid}-${Date.now().toString(36)}`,
);

export const E2E_PORT = Number(process.env.LIVEKEEPER_E2E_PORT);
export const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
export const E2E_ROOT = process.env.LIVEKEEPER_E2E_ROOT;

/** 録画の保存先（start-server.mjs が LIVEKEEPER_RECORDINGS_DIR に渡す） */
export const RECORDINGS_DIR = path.join(E2E_ROOT, 'recordings');

/** 一時 DB に設定するテスト用の管理者パスワード。本番の DB には使わない */
export const ADMIN_PASSWORD = 'e2e-test-admin-password';

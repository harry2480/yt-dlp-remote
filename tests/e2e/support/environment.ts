import os from 'node:os';
import path from 'node:path';

/**
 * E2E の実行環境（docs/testing.md §5.2）。playwright.config.ts とテストの両方から読む。
 * 一時ディレクトリの場所は、設定を最初に読んだプロセス（Playwright の親プロセス）で決めて環境変数に置き、
 * ワーカーやサーバーの起動スクリプト（start-server.mjs）へ引き継ぐ。ディレクトリは起動スクリプトが作り、終了時に消す。
 */

process.env.YTLR_E2E_PORT ??= '3199';
process.env.YTLR_E2E_ROOT ??= path.join(
	os.tmpdir(),
	`ytlr-e2e-${process.pid}-${Date.now().toString(36)}`,
);

export const E2E_PORT = Number(process.env.YTLR_E2E_PORT);
export const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
export const E2E_ROOT = process.env.YTLR_E2E_ROOT;

/** 録画の保存先（start-server.mjs が YTLR_RECORDINGS_DIR に渡す） */
export const RECORDINGS_DIR = path.join(E2E_ROOT, 'recordings');

/** 一時 DB に設定するテスト用の管理者パスワード。本番の DB には使わない */
export const ADMIN_PASSWORD = 'e2e-test-admin-password';

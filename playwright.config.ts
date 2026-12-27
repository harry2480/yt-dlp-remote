import { defineConfig, devices } from '@playwright/test';
import { ADMIN_PASSWORD, BASE_URL, E2E_PORT, E2E_ROOT } from './tests/e2e/support/environment';

/**
 * E2E テスト（要件定義 §24.3、docs/testing.md §1.3・§5.2）。
 * スマートフォン相当の画面（iPhone 13 の画面サイズ・タッチ操作）を Chromium で動かす。
 * サーバーは模擬録画エンジンと一時ディレクトリで起動し、実 YouTube へは接続しない。
 */
export default defineConfig({
	testDir: './tests/e2e',
	// 録画の同時実行数の上限（既定 3）を共有する 1 つのサーバーを使うため、テストは順に実行する
	workers: 1,
	fullyParallel: false,
	forbidOnly: !!process.env.CI,
	retries: 0,
	// 時間指定録画は、分単位の開始日時になるまで最大 1 分ほど待つ
	timeout: 60_000,
	expect: { timeout: 10_000 },
	reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
	use: {
		baseURL: BASE_URL,
		locale: 'ja-JP',
		timezoneId: 'Asia/Tokyo',
		// Service Worker を通すと page.route で通信を差し替えられないため止める
		serviceWorkers: 'block',
		trace: 'retain-on-failure',
		screenshot: 'only-on-failure',
	},
	projects: [
		{
			name: 'iPhone 13 (Chromium)',
			use: { ...devices['iPhone 13'], browserName: 'chromium' },
		},
	],
	webServer: {
		command: 'node tests/e2e/support/start-server.mjs',
		url: `${BASE_URL}/api/v1/health`,
		reuseExistingServer: false,
		// 画面のビルドを含む
		timeout: 180_000,
		gracefulShutdown: { signal: 'SIGTERM', timeout: 20_000 },
		stdout: 'ignore',
		stderr: 'pipe',
		env: {
			LIVEKEEPER_E2E_ROOT: E2E_ROOT,
			LIVEKEEPER_E2E_PORT: String(E2E_PORT),
			LIVEKEEPER_E2E_ADMIN_PASSWORD: ADMIN_PASSWORD,
		},
	},
});

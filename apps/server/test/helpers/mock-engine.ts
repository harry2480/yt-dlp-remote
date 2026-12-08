import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createYtDlpChannelChecker } from '../../src/monitoring/channel-checker';
import { createSpawnRecordingEngine } from '../../src/recording/engine';
import { createMediaPostProcessor } from '../../src/recording/media-post-process';

/** 模擬録画エンジン（test/fixtures/mock-ytdlp.mjs）の絶対パス */
const MOCK_YTDLP_PATH = fileURLToPath(new URL('../fixtures/mock-ytdlp.mjs', import.meta.url));

/**
 * 模擬の yt-dlp・FFmpeg・FFprobe に渡す PATH。本番では PATH を設定した実行ファイルのディレクトリと
 * /usr/bin・/bin に絞るが、模擬は `#!/usr/bin/env node` で動くため、テストを動かしている node の場所を加える
 */
const MOCK_TOOL_PATH = [
	path.dirname(MOCK_YTDLP_PATH),
	path.dirname(process.execPath),
	'/usr/bin',
	'/bin',
].join(':');

export type MockScenario =
	| 'normal'
	| 'delayed-start'
	| 'crash'
	| 'network-error'
	| 'long'
	| 'ignore-sigint'
	| 'silent'
	| 'fragments'
	| 'flaky'
	| 'unmerged'
	| 'unmerged-partial'
	| 'never-live'
	| 'merged-then-error'
	| 'merged-then-crash'
	| 'never-live-flaky'
	| 'auth-required';

/** 模擬の FFmpeg・FFprobe（test/fixtures/mock-ffmpeg.mjs、mock-ffprobe.mjs）を使う録画後の処理 */
export function createMockPostProcessor(
	env: Record<string, string> = {},
	availableBytes = Number.MAX_SAFE_INTEGER,
) {
	return createMediaPostProcessor({
		ffmpegPath: fileURLToPath(new URL('../fixtures/mock-ffmpeg.mjs', import.meta.url)),
		ffprobePath: fileURLToPath(new URL('../fixtures/mock-ffprobe.mjs', import.meta.url)),
		availableBytes: () => availableBytes,
		env: { PATH: MOCK_TOOL_PATH, ...env },
	});
}

export function createMockEngine(scenario: MockScenario, env: Record<string, string> = {}) {
	return createSpawnRecordingEngine({
		executablePath: MOCK_YTDLP_PATH,
		env: { PATH: MOCK_TOOL_PATH, MOCK_YTDLP_SCENARIO: scenario, ...env },
	});
}

/**
 * 模擬録画エンジンでチャンネルの配信状態を確かめる（FR-014）。状態は MOCK_YTDLP_CHANNELS_FILE の JSON で指定する。
 * 実 YouTube にはアクセスしない
 */
export function createMockChannelChecker(
	env: Record<string, string>,
	options: { timeoutMs?: number; maxOutputBytes?: number } = {},
) {
	return createYtDlpChannelChecker({ executablePath: MOCK_YTDLP_PATH, env, ...options });
}

export async function waitFor<T>(
	read: () => T,
	predicate: (value: T) => boolean,
	timeoutMs = 5_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (predicate(value)) return value;
		if (Date.now() > deadline) {
			throw new Error(`条件を満たしませんでした: ${JSON.stringify(value)}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

import { fileURLToPath } from 'node:url';
import { createSpawnRecordingEngine } from '../../src/recording/engine';

/** 模擬録画エンジン（test/fixtures/mock-ytdlp.mjs）の絶対パス */
const MOCK_YTDLP_PATH = fileURLToPath(new URL('../fixtures/mock-ytdlp.mjs', import.meta.url));

export type MockScenario =
	| 'normal'
	| 'delayed-start'
	| 'crash'
	| 'network-error'
	| 'long'
	| 'ignore-sigint'
	| 'silent'
	| 'fragments'
	| 'flaky';

export function createMockEngine(scenario: MockScenario, env: Record<string, string> = {}) {
	return createSpawnRecordingEngine({
		executablePath: MOCK_YTDLP_PATH,
		env: { MOCK_YTDLP_SCENARIO: scenario, ...env },
	});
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

import { describe, expect, it } from 'vitest';
import { formatBytes, formatDuration, recordingDurationSeconds } from './labels';

describe('formatBytes', () => {
	it('1024 単位で表示する', () => {
		expect(formatBytes(0)).toBe('0 B');
		expect(formatBytes(1536)).toBe('1.5 KB');
		expect(formatBytes(50 * 1024 ** 3)).toBe('50.0 GB');
		expect(formatBytes(512 * 1024 ** 3)).toBe('512 GB');
		expect(formatBytes(3 * 1024 ** 5)).toBe('3072 TB');
		expect(formatBytes(-1)).toBe('-');
	});
});

describe('formatDuration', () => {
	it('時間・分・秒で表示する', () => {
		expect(formatDuration(5)).toBe('5秒');
		expect(formatDuration(125)).toBe('2分5秒');
		expect(formatDuration(3 * 3600 + 7 * 60 + 9)).toBe('3時間7分');
		expect(formatDuration(-1)).toBe('-');
	});
});

describe('recordingDurationSeconds', () => {
	it('開始と終了の両方があるときだけ秒数を返す', () => {
		expect(
			recordingDurationSeconds({
				startedAt: '2026-12-05T12:00:00Z',
				finishedAt: '2026-12-05T13:30:00Z',
			}),
		).toBe(5400);
		expect(
			recordingDurationSeconds({ startedAt: '2026-12-05T12:00:00Z', finishedAt: null }),
		).toBeNull();
	});
});

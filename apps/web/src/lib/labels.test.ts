import { describe, expect, it } from 'vitest';
import { formatBytes } from './labels';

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

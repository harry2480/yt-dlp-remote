import { describe, expect, it } from 'vitest';
import { formatDateTime } from './format';

describe('formatDateTime', () => {
	it('Asia/Tokyo の日時で表示する', () => {
		expect(formatDateTime(new Date('2026-12-05T15:30:05Z'))).toBe('2026/12/06 00:30:05');
	});
});

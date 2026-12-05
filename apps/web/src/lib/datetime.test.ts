import { describe, expect, it } from 'vitest';
import { tokyoLocalToIso, toTokyoLocal } from './datetime';

describe('tokyoLocalToIso', () => {
	it('入力を Asia/Tokyo の日時として扱う', () => {
		const iso = tokyoLocalToIso('2026-12-20T18:00');
		expect(iso).toBe('2026-12-20T18:00:00+09:00');
		expect(new Date(iso ?? '').toISOString()).toBe('2026-12-20T09:00:00.000Z');
	});

	it('形式が違う・存在しない日時は null', () => {
		expect(tokyoLocalToIso('')).toBeNull();
		expect(tokyoLocalToIso('2026-12-20')).toBeNull();
		expect(tokyoLocalToIso('2026-13-40T25:00')).toBeNull();
	});
});

describe('toTokyoLocal', () => {
	it('UTC の日時を Asia/Tokyo の入力値にする', () => {
		expect(toTokyoLocal(new Date('2026-12-20T15:30:45Z'))).toBe('2026-12-21T00:30');
	});
});

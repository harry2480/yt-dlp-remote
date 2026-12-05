import { describe, expect, it } from 'vitest';
import { resolveEndDeadline } from './end-condition';

describe('resolveEndDeadline', () => {
	const endAt = new Date('2026-12-20T11:00:00Z');

	it('終了時刻指定は、配信開始が遅れても終了時刻を変えない', () => {
		for (const startedAt of [
			new Date('2026-12-20T09:00:00Z'),
			new Date('2026-12-20T10:30:00Z'),
			null,
		]) {
			expect(
				resolveEndDeadline({
					endType: 'end_at',
					endAt,
					durationSeconds: null,
					recordingStartedAt: startedAt,
				}),
			).toEqual(endAt);
		}
	});

	it('録画時間指定は、実際の録画開始から数える', () => {
		expect(
			resolveEndDeadline({
				endType: 'duration',
				endAt: null,
				durationSeconds: 3_600,
				recordingStartedAt: new Date('2026-12-20T09:15:00Z'),
			}),
		).toEqual(new Date('2026-12-20T10:15:00Z'));
		expect(
			resolveEndDeadline({
				endType: 'duration',
				endAt: null,
				durationSeconds: 3_600,
				recordingStartedAt: null,
			}),
		).toBeNull();
	});

	it('配信終了まで・手動停止は終了時刻を持たない', () => {
		for (const endType of ['stream_end', 'manual'] as const) {
			expect(
				resolveEndDeadline({
					endType,
					endAt: null,
					durationSeconds: null,
					recordingStartedAt: new Date(),
				}),
			).toBeNull();
		}
	});
});

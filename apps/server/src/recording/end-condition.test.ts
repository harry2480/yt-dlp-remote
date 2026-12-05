import { describe, expect, it } from 'vitest';
import { resolveEndDeadline, resolveStopDeadline } from './end-condition';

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

describe('resolveStopDeadline', () => {
	const startedAt = new Date('2026-12-20T09:00:00Z');
	const HOUR = 3_600_000;
	const MAX = 24 * HOUR;

	function deadline(input: Partial<Parameters<typeof resolveStopDeadline>[0]>) {
		return resolveStopDeadline({
			endType: 'stream_end',
			endAt: null,
			durationSeconds: null,
			recordingStartedAt: startedAt,
			maxRecordingDurationMs: MAX,
			...input,
		});
	}

	it.each(['stream_end', 'manual'] as const)(
		'%s は最大録画時間だけで止める（maximum_duration）',
		(endType) => {
			expect(deadline({ endType })).toEqual({
				at: new Date(startedAt.getTime() + MAX),
				reason: 'maximum_duration',
			});
		},
	);

	it('終了時刻指定は scheduled_end で止める', () => {
		const endAt = new Date('2026-12-20T11:00:00Z');
		expect(deadline({ endType: 'end_at', endAt })).toEqual({ at: endAt, reason: 'scheduled_end' });
	});

	it('終了時刻指定は、録画を始める前（配信開始待ち）でも終了時刻で止める', () => {
		const endAt = new Date('2026-12-20T11:00:00Z');
		expect(deadline({ endType: 'end_at', endAt, recordingStartedAt: null })).toEqual({
			at: endAt,
			reason: 'scheduled_end',
		});
	});

	it('録画時間指定は、実際の録画開始から数えて duration_limit で止める', () => {
		expect(deadline({ endType: 'duration', durationSeconds: 1_800 })).toEqual({
			at: new Date(startedAt.getTime() + 1_800_000),
			reason: 'duration_limit',
		});
		// 録画を始めていなければ、まだ止める時刻は無い
		expect(
			deadline({ endType: 'duration', durationSeconds: 1_800, recordingStartedAt: null }),
		).toBeNull();
	});

	it('配信終了まで・手動停止で、録画を始めていなければ止める時刻は無い', () => {
		expect(deadline({ endType: 'stream_end', recordingStartedAt: null })).toBeNull();
		expect(deadline({ endType: 'manual', recordingStartedAt: null })).toBeNull();
	});

	it('終了条件が最大録画時間より後なら、最大録画時間（maximum_duration）で止める', () => {
		expect(deadline({ endType: 'duration', durationSeconds: 30 * 3_600 })).toEqual({
			at: new Date(startedAt.getTime() + MAX),
			reason: 'maximum_duration',
		});
		expect(deadline({ endType: 'end_at', endAt: new Date(startedAt.getTime() + MAX) })).toEqual({
			at: new Date(startedAt.getTime() + MAX),
			reason: 'maximum_duration',
		});
	});
});

import { describe, expect, it } from 'vitest';
import { determineStopReason, isIntendedStop, resolveFinalStatus } from './stop-reason';

describe('determineStopReason', () => {
	it.each([
		[{ userRequested: true }, 'user_requested'],
		[{ scheduledEndReached: true }, 'scheduled_end'],
		[{ durationLimitReached: true }, 'duration_limit'],
		[{ maximumDurationReached: true }, 'maximum_duration'],
		[{ diskFull: true }, 'disk_full'],
		[{ hostShutdown: true }, 'host_shutdown'],
		[{ streamEnded: true }, 'stream_ended'],
		[{ networkError: true }, 'network_error'],
		[{ processError: true }, 'process_error'],
		[{}, 'unknown'],
	] as const)('%o は %s', (signals, expected) => {
		expect(determineStopReason(signals)).toBe(expected);
	});

	it('手動停止は停止に伴うプロセス終了より優先する', () => {
		expect(determineStopReason({ userRequested: true, processError: true })).toBe('user_requested');
	});

	it('録画時間指定と最大録画時間を区別し、同時なら最大録画時間とする', () => {
		expect(determineStopReason({ durationLimitReached: true })).toBe('duration_limit');
		expect(determineStopReason({ durationLimitReached: true, maximumDurationReached: true })).toBe(
			'maximum_duration',
		);
	});

	it('容量不足による停止はネットワーク障害より優先する', () => {
		expect(determineStopReason({ diskFull: true, networkError: true })).toBe('disk_full');
	});

	it('配信終了とネットワーク障害が同時なら配信終了とする（暫定。#17 の実機検証で確定）', () => {
		expect(determineStopReason({ streamEnded: true, networkError: true })).toBe('stream_ended');
	});
});

describe('isIntendedStop', () => {
	it.each([
		['stream_ended', true],
		['user_requested', true],
		['scheduled_end', true],
		['duration_limit', true],
		['maximum_duration', true],
		['disk_full', false],
		['network_error', false],
		['process_error', false],
		['host_shutdown', false],
		['unknown', false],
	] as const)('%s → %s', (reason, expected) => {
		expect(isIntendedStop(reason)).toBe(expected);
	});
});

describe('resolveFinalStatus', () => {
	it('手動停止で有効なファイルがあれば completed', () => {
		expect(
			resolveFinalStatus({ reason: 'user_requested', hasValidFile: true, recordingStarted: true }),
		).toBe('completed');
	});

	it('障害で終わっても有効なファイルがあれば partial', () => {
		expect(
			resolveFinalStatus({ reason: 'network_error', hasValidFile: true, recordingStarted: true }),
		).toBe('partial');
		expect(
			resolveFinalStatus({ reason: 'disk_full', hasValidFile: true, recordingStarted: true }),
		).toBe('partial');
	});

	it('録画開始前（配信開始待ちなど）に手動停止した場合は cancelled', () => {
		expect(
			resolveFinalStatus({
				reason: 'user_requested',
				hasValidFile: false,
				recordingStarted: false,
			}),
		).toBe('cancelled');
	});

	it('有効なファイルが無ければ failed、ホスト終了なら interrupted', () => {
		expect(
			resolveFinalStatus({ reason: 'user_requested', hasValidFile: false, recordingStarted: true }),
		).toBe('failed');
		expect(
			resolveFinalStatus({ reason: 'process_error', hasValidFile: false, recordingStarted: true }),
		).toBe('failed');
		expect(
			resolveFinalStatus({ reason: 'host_shutdown', hasValidFile: false, recordingStarted: true }),
		).toBe('interrupted');
	});
});

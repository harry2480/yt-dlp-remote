import { describe, expect, it } from 'vitest';
import { classifyExit, isAccessRestricted, summarizeStderr } from './exit-classifier';

describe('classifyExit', () => {
	it.each([
		[{ exitCode: 0, signal: null, stderrTail: '' }, {}, 'stream_ended'],
		[
			{ exitCode: 1, signal: null, stderrTail: 'ERROR: HTTP Error 503: Service Unavailable' },
			{},
			'network_error',
		],
		[
			{ exitCode: 1, signal: null, stderrTail: 'ERROR: Connection reset by peer' },
			{},
			'network_error',
		],
		[{ exitCode: 1, signal: null, stderrTail: 'ERROR: Video unavailable' }, {}, 'process_error'],
		[{ exitCode: null, signal: 'SIGKILL', stderrTail: '' }, {}, 'process_error'],
		[{ exitCode: 0, signal: null, stderrTail: '' }, { hostShutdown: true }, 'host_shutdown'],
	] as const)('%o → %s', (exit, options, expected) => {
		expect(classifyExit(exit, options)).toBe(expected);
	});
});

describe('summarizeStderr', () => {
	it('最後の ERROR 行を返す', () => {
		expect(summarizeStderr('WARNING: a\nERROR: first\nERROR: second\nmore\n')).toBe(
			'ERROR: second',
		);
	});

	it('ERROR 行が無ければ最後の行、空なら null', () => {
		expect(summarizeStderr('a\nb\n')).toBe('b');
		expect(summarizeStderr('')).toBeNull();
	});
});

describe('isAccessRestricted', () => {
	it.each([
		'ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.',
		'ERROR: [youtube] abc: Join this channel to get access to members-only content',
		"ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video",
		'ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader',
		'ERROR: unable to download video data: HTTP Error 403: Forbidden',
	])('再試行しない: %s', (stderr) => {
		expect(isAccessRestricted(stderr)).toBe(true);
	});

	it.each([
		'ERROR: Unable to download: HTTP Error 503: Service Unavailable',
		'ERROR: [youtube] abc: This live event will begin in 10 minutes.',
		'',
	])('再試行の対象になりうる: %s', (stderr) => {
		expect(isAccessRestricted(stderr)).toBe(false);
	});
});

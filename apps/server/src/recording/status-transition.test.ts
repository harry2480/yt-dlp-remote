import { RECORDING_STATUSES, type RecordingStatus } from '@app/shared';
import { describe, expect, it } from 'vitest';
import {
	assertTransition,
	canTransition,
	InvalidStatusTransitionError,
	isTerminalStatus,
} from './status-transition';

/** 仕様（§10.3）として許可する遷移。実装の表とは独立に書き、取りこぼしを検出する。 */
const EXPECTED: ReadonlySet<string> = new Set([
	'queued>waiting',
	'queued>starting',
	'queued>cancelled',
	'queued>missed',
	'queued>failed',
	'waiting>starting',
	'waiting>recording',
	'waiting>retrying',
	'waiting>stopping',
	'waiting>cancelled',
	// 最大待機時間を過ぎても配信が始まらない（FR-003、§10.3）
	'waiting>missed',
	'waiting>failed',
	'waiting>interrupted',
	'starting>recording',
	'starting>retrying',
	// 配信開始前の再試行で起動し直した待機が、最大待機時間を過ぎた（FR-003）
	'starting>missed',
	'starting>stopping',
	'starting>failed',
	'starting>interrupted',
	'recording>stopping',
	'recording>processing',
	'recording>retrying',
	'recording>failed',
	'recording>interrupted',
	'retrying>starting',
	'retrying>stopping',
	'retrying>processing',
	'retrying>failed',
	'retrying>interrupted',
	'stopping>processing',
	'stopping>cancelled',
	'stopping>failed',
	'stopping>interrupted',
	'processing>completed',
	'processing>partial',
	'processing>failed',
	'processing>interrupted',
	'failed>queued',
	'interrupted>queued',
]);

const allPairs: [RecordingStatus, RecordingStatus][] = RECORDING_STATUSES.flatMap((from) =>
	RECORDING_STATUSES.map((to): [RecordingStatus, RecordingStatus] => [from, to]),
);

describe('録画ステータスの遷移', () => {
	it.each(allPairs.filter(([f, t]) => EXPECTED.has(`${f}>${t}`)))(
		'%s → %s は許可する',
		(from, to) => {
			expect(canTransition(from, to)).toBe(true);
			expect(() => assertTransition(from, to)).not.toThrow();
		},
	);

	it.each(allPairs.filter(([f, t]) => !EXPECTED.has(`${f}>${t}`)))(
		'%s → %s は拒否する',
		(from, to) => {
			expect(canTransition(from, to)).toBe(false);
			expect(() => assertTransition(from, to)).toThrow(InvalidStatusTransitionError);
		},
	);

	it('基本経路をたどれる', () => {
		const path: RecordingStatus[] = [
			'queued',
			'waiting',
			'starting',
			'recording',
			'stopping',
			'processing',
			'completed',
		];
		for (let i = 1; i < path.length; i++) {
			expect(canTransition(path[i - 1] as RecordingStatus, path[i] as RecordingStatus)).toBe(true);
		}
	});

	it('例外に遷移元と遷移先を含める', () => {
		try {
			assertTransition('completed', 'recording');
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(InvalidStatusTransitionError);
			expect((error as InvalidStatusTransitionError).from).toBe('completed');
			expect((error as InvalidStatusTransitionError).to).toBe('recording');
		}
	});
});

describe('isTerminalStatus', () => {
	it.each([
		['completed', true],
		['partial', true],
		['failed', true],
		['interrupted', true],
		['cancelled', true],
		['missed', true],
		['queued', false],
		['waiting', false],
		['starting', false],
		['recording', false],
		['retrying', false],
		['stopping', false],
		['processing', false],
	] as const)('%s → %s', (status, expected) => {
		expect(isTerminalStatus(status)).toBe(expected);
	});
});

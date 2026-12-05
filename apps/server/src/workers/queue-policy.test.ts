import { describe, expect, it } from 'vitest';
import { planQueue, type QueuedJob } from './queue-policy';

const NOW = new Date('2026-12-05T12:00:00.000Z');
const MINUTE = 60_000;
const GRACE = 30 * MINUTE;

function job(id: string, overrides: Partial<QueuedJob> = {}): QueuedJob {
	return {
		id,
		scheduleId: null,
		scheduledAt: null,
		requestedAt: new Date(NOW.getTime() - MINUTE),
		endType: 'stream_end',
		endAt: null,
		waitForLive: false,
		...overrides,
	};
}

function plan(jobs: QueuedJob[], availableSlots: number) {
	return planQueue(jobs, { now: NOW, availableSlots, missedGraceMs: GRACE });
}

describe('planQueue', () => {
	it('空き枠の数を超えて起動しない', () => {
		const jobs = ['a', 'b', 'c', 'd', 'e'].map((id) => job(id));
		expect(plan(jobs, 3).launch).toHaveLength(3);
		expect(plan(jobs, 1).launch).toHaveLength(1);
		expect(plan(jobs, 0).launch).toEqual([]);
		expect(plan(jobs, -1).launch).toEqual([]);
	});

	it('上限に達していても、待機中のジョブは missed にしない', () => {
		const result = plan([job('a'), job('b')], 0);
		expect(result).toEqual({ expired: [], launch: [] });
	});

	it('予約由来のジョブを即時録画より先に取り出す', () => {
		const instant = job('instant', { requestedAt: new Date(NOW.getTime() - 20 * MINUTE) });
		const scheduled = job('scheduled', {
			scheduleId: 's1',
			scheduledAt: new Date(NOW.getTime() - MINUTE),
			requestedAt: new Date(NOW.getTime() - MINUTE),
		});
		expect(plan([instant, scheduled], 1).launch).toEqual(['scheduled']);
		expect(plan([instant, scheduled], 2).launch).toEqual(['scheduled', 'instant']);
	});

	it('同じ種類のジョブは基準時刻の古い順に取り出す', () => {
		const jobs = [
			job('new', { requestedAt: new Date(NOW.getTime() - MINUTE) }),
			job('old', { requestedAt: new Date(NOW.getTime() - 5 * MINUTE) }),
			job('s-late', {
				scheduleId: 's2',
				scheduledAt: new Date(NOW.getTime() - MINUTE),
				requestedAt: new Date(NOW.getTime() - 3 * MINUTE),
			}),
			job('s-early', {
				scheduleId: 's1',
				scheduledAt: new Date(NOW.getTime() - 2 * MINUTE),
				requestedAt: new Date(NOW.getTime() - MINUTE),
			}),
		];
		expect(plan(jobs, 4).launch).toEqual(['s-early', 's-late', 'old', 'new']);
	});

	it('待機期限（待機キューに入ってから missed_schedule_grace）を過ぎたジョブは missed にする', () => {
		const result = plan(
			[
				job('instant-expired', { requestedAt: new Date(NOW.getTime() - GRACE - 1) }),
				job('instant-boundary', { requestedAt: new Date(NOW.getTime() - GRACE) }),
				job('scheduled-expired', {
					scheduleId: 's1',
					scheduledAt: new Date(NOW.getTime() - 40 * MINUTE),
					requestedAt: new Date(NOW.getTime() - 31 * MINUTE),
				}),
				// 遅れて登録された予約由来のジョブは、予約の開始日時ではなく登録した時刻から数える
				job('scheduled-late', {
					scheduleId: 's2',
					scheduledAt: new Date(NOW.getTime() - 40 * MINUTE),
					requestedAt: new Date(NOW.getTime() - MINUTE),
				}),
			],
			3,
		);
		expect(result.expired).toEqual([
			{ id: 'instant-expired', reason: 'wait_expired' },
			{ id: 'scheduled-expired', reason: 'wait_expired' },
		]);
		expect(result.launch).toEqual(['scheduled-late', 'instant-boundary']);
	});

	it('終了時刻を過ぎたジョブは起動せず missed にする', () => {
		const result = plan(
			[
				job('ended', { endType: 'end_at', endAt: NOW }),
				job('not-yet', { endType: 'end_at', endAt: new Date(NOW.getTime() + 1) }),
			],
			3,
		);
		expect(result.expired).toEqual([{ id: 'ended', reason: 'end_passed' }]);
		expect(result.launch).toEqual(['not-yet']);
	});

	it('配信開始待ちのジョブは待機の枠で数え、録画の枠を使わない', () => {
		const jobs = [
			job('w1', { waitForLive: true }),
			job('w2', { waitForLive: true }),
			job('w3', { waitForLive: true }),
			job('r1'),
		];
		const result = planQueue(jobs, {
			now: NOW,
			availableSlots: 1,
			availableWaitingSlots: 2,
			missedGraceMs: GRACE,
		});
		expect(result.launch).toEqual(['w1', 'w2', 'r1']);
	});

	it('待機の枠が無ければ、配信開始待ちのジョブは queued のまま待つ（missed にしない）', () => {
		const result = planQueue([job('w1', { waitForLive: true })], {
			now: NOW,
			availableSlots: 3,
			availableWaitingSlots: 0,
			missedGraceMs: GRACE,
		});
		expect(result).toEqual({ expired: [], launch: [] });
	});

	it('配信開始待ちのジョブは、待機キューの期限を過ぎても missed にしない（終了時刻の超過は除く）', () => {
		const old = new Date(NOW.getTime() - 2 * GRACE);
		const result = planQueue(
			[
				job('w1', { waitForLive: true, requestedAt: old }),
				job('w2', {
					waitForLive: true,
					requestedAt: old,
					endType: 'end_at',
					endAt: new Date(NOW.getTime() - MINUTE),
				}),
			],
			{ now: NOW, availableSlots: 3, availableWaitingSlots: 0, missedGraceMs: GRACE },
		);
		expect(result).toEqual({ expired: [{ id: 'w2', reason: 'end_passed' }], launch: [] });
	});
});

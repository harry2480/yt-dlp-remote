import { describe, expect, it } from 'vitest';
import { decideRecovery, needsInspection } from './recovery-policy';

const started = new Date('2026-12-05T10:00:00.400Z');

describe('decideRecovery', () => {
	it('試行の記録が無い・プロセスを起動していなければ、調べずに中断とする', () => {
		expect(needsInspection(undefined)).toBe(false);
		expect(needsInspection({ processId: null, processStartedAt: null })).toBe(false);
		expect(decideRecovery(undefined, undefined)).toEqual({
			action: 'interrupt',
			reason: 'no_process',
		});
		expect(decideRecovery({ processId: null, processStartedAt: null }, undefined)).toEqual({
			action: 'interrupt',
			reason: 'no_process',
		});
	});

	it('前回のプロセスが残っていて開始時刻も一致すれば、止める対象にする', () => {
		const recorded = { processId: 4321, processStartedAt: started };
		expect(needsInspection(recorded)).toBe(true);
		// ps の lstart は秒単位のため、1 秒以内の差は同じプロセスとみなす
		expect(
			decideRecovery(recorded, {
				state: 'running',
				startedAt: new Date('2026-12-05T10:00:00.000Z'),
			}),
		).toEqual({ action: 'terminate', pid: 4321 });
	});

	it('PID が別のプロセスに再利用されていれば、シグナルを送らない', () => {
		expect(
			decideRecovery(
				{ processId: 4321, processStartedAt: started },
				{ state: 'running', startedAt: new Date('2026-12-05T11:30:00Z') },
			),
		).toEqual({ action: 'interrupt', reason: 'process_mismatch' });
	});

	it('開始時刻を記録できていなければ、PID だけで同一と判断しない', () => {
		expect(
			decideRecovery(
				{ processId: 4321, processStartedAt: null },
				{ state: 'running', startedAt: started },
			),
		).toEqual({ action: 'interrupt_without_files', reason: 'start_time_unknown' });
	});

	it('プロセスが無ければ中断とし、ファイルを移してよい', () => {
		expect(
			decideRecovery({ processId: 4321, processStartedAt: started }, { state: 'not_found' }),
		).toEqual({ action: 'interrupt', reason: 'process_gone' });
	});

	it('ps が失敗したら、シグナルを送らずファイルも動かさない', () => {
		expect(
			decideRecovery({ processId: 4321, processStartedAt: started }, { state: 'error' }),
		).toEqual({ action: 'interrupt_without_files', reason: 'inspection_failed' });
	});
});

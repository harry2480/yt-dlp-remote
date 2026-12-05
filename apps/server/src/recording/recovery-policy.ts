import { isSameProcess, type ProcessInspection } from './process-identity';

/**
 * 再起動時の復旧方針（要件定義 §17.1〜17.3、§7.2）。
 * バックエンドが落ちた後は、録画プロセスの標準出力へ再接続できず、終了コードも受け取れない。
 * そのため実行中として記録されたジョブは管理を再開せず、中断（interrupted）として確定させる。
 * 前回の録画プロセスが残っていれば止めてから確定させる。ただし PID だけでは同一性を判断せず、
 * 記録したプロセス開始時刻と OS 上の開始時刻が一致した場合に限ってシグナルを送る。
 */

/**
 * 前回の録画プロセスが止まったことを確かめられないまま中断としたジョブの errorCode。
 * プロセスが動き続けているかもしれないため、再実行（retry API）で二重に起動しない
 */
export const ORPHAN_UNVERIFIED = 'ORPHAN_UNVERIFIED';

type RecordedProcess = {
	processId: number | null;
	processStartedAt: Date | null;
};

type RecoveryDecision =
	/** 前回の録画プロセスが残っている。止めてからファイルを移し、中断として確定させる */
	| { action: 'terminate'; pid: number }
	/** プロセスは残っていない。ファイルを移し、中断として確定させる */
	| { action: 'interrupt'; reason: 'no_process' | 'process_gone' | 'process_mismatch' }
	/**
	 * 同一性を確かめられない。シグナルを送らず、ファイルも動かさずに中断として確定させる
	 * （まだ書き込んでいるかもしれないファイルを移さない）
	 */
	| { action: 'interrupt_without_files'; reason: 'start_time_unknown' | 'inspection_failed' };

/** 記録された録画プロセスを調べる必要があるか。プロセスを起動していなければ調べない */
export function needsInspection(recorded: RecordedProcess | undefined): recorded is {
	processId: number;
	processStartedAt: Date | null;
} {
	return recorded?.processId !== null && recorded?.processId !== undefined;
}

/**
 * 前回の試行の記録と、その PID を ps で調べた結果から復旧の方法を決める。
 * inspection は needsInspection が true のときだけ渡す。
 */
export function decideRecovery(
	recorded: RecordedProcess | undefined,
	inspection: ProcessInspection | undefined,
): RecoveryDecision {
	if (!needsInspection(recorded) || !inspection) {
		return { action: 'interrupt', reason: 'no_process' };
	}
	switch (inspection.state) {
		case 'not_found':
			return { action: 'interrupt', reason: 'process_gone' };
		case 'error':
			return { action: 'interrupt_without_files', reason: 'inspection_failed' };
		case 'running':
			// 開始時刻を記録できていなければ、PID だけでは同一と判断しない
			if (!recorded.processStartedAt) {
				return { action: 'interrupt_without_files', reason: 'start_time_unknown' };
			}
			// PID が別のプロセスに再利用されている。そのプロセスにはシグナルを送らない
			if (!isSameProcess(recorded.processStartedAt, inspection.startedAt)) {
				return { action: 'interrupt', reason: 'process_mismatch' };
			}
			return { action: 'terminate', pid: recorded.processId };
	}
}

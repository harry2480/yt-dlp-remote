import { execFile } from 'node:child_process';

/**
 * プロセスの同一性の照合（要件定義 §7.2、CLAUDE.md）。
 * PID は再利用されるため、PID だけで録画プロセスと判断せず、OS 上のプロセス開始時刻と照合する。
 */

/** ps の実行ファイル（絶対パスで固定する） */
const PS_PATH = '/bin/ps';

/** ps の lstart は秒単位のため、記録した時刻との差をこの範囲まで同一とみなす */
const START_TIME_TOLERANCE_MS = 1_000;

/** ps で調べた結果。ps 自体の失敗（error）と、プロセスが無いこと（not_found）を区別する */
export type ProcessInspection =
	| { state: 'running'; startedAt: Date }
	| { state: 'not_found' }
	| { state: 'error' };

export type ProcessInspector = {
	inspect(pid: number): Promise<ProcessInspection>;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * `ps -o lstart=` の出力（例: `Sat Dec  5 19:00:00 2026`）を UTC として解釈する。
 * ps は TZ=UTC で起動するため、サーバーのタイムゾーンや夏時間の影響を受けない。解釈できなければ null。
 */
export function parsePsStartTime(output: string): Date | null {
	const match = /^\s*\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/.exec(
		output,
	);
	if (!match) return null;
	const [, monthName, day, hour, minute, second, year] = match;
	const month = MONTHS.indexOf(monthName ?? '');
	if (month === -1) return null;
	const date = new Date(
		Date.UTC(Number(year), month, Number(day), Number(hour), Number(minute), Number(second)),
	);
	return Number.isNaN(date.getTime()) ? null : date;
}

/** 記録したプロセス開始時刻と、現在その PID で動いているプロセスの開始時刻が一致するか */
export function isSameProcess(recordedStartedAt: Date, actualStartedAt: Date): boolean {
	return (
		Math.abs(recordedStartedAt.getTime() - actualStartedAt.getTime()) <= START_TIME_TOLERANCE_MS
	);
}

/** ps でプロセスの開始時刻を調べる */
export function createPsProcessInspector(): ProcessInspector {
	return {
		inspect(pid) {
			if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ state: 'not_found' });
			return new Promise((resolve) => {
				execFile(
					PS_PATH,
					['-o', 'lstart=', '-p', String(pid)],
					// 曜日・月の表記と時刻のタイムゾーンを固定する
					{ env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 5_000 },
					(error, stdout) => {
						if (error) {
							// 該当するプロセスが無い場合、ps は出力なしで終了コード 1 を返す
							const notFound = error.code === 1 && stdout.trim() === '';
							resolve(notFound ? { state: 'not_found' } : { state: 'error' });
							return;
						}
						const startedAt = parsePsStartTime(stdout);
						resolve(startedAt ? { state: 'running', startedAt } : { state: 'error' });
					},
				);
			});
		},
	};
}

import { execFile } from 'node:child_process';

/**
 * プロセスの同一性の照合（要件定義 §7.2、CLAUDE.md）。
 * PID は再利用されるため、PID だけで録画プロセスと判断せず、OS 上のプロセス開始時刻と照合する。
 */

/** ps の実行ファイル（絶対パスで固定する） */
const PS_PATH = '/bin/ps';

/** ps の lstart は秒単位のため、記録した時刻との差をこの範囲まで同一とみなす */
const START_TIME_TOLERANCE_MS = 1_000;

export type ProcessInspector = {
	/** プロセスの開始時刻。プロセスが無い場合は null */
	startTime(pid: number): Promise<Date | null>;
};

/**
 * `ps -o lstart=` の出力（例: `Sat Dec  5 19:00:00 2026`）をローカル時刻として解釈する。
 * 解釈できなければ null。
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
		Number(year),
		month,
		Number(day),
		Number(hour),
		Number(minute),
		Number(second),
	);
	return Number.isNaN(date.getTime()) ? null : date;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * 記録したプロセス開始時刻と、現在その PID で動いているプロセスの開始時刻が一致するか。
 * どちらかが不明な場合は一致とみなさない（別のプロセスへシグナルを送らないため）。
 */
export function isSameProcess(
	recordedStartedAt: Date | null,
	actualStartedAt: Date | null,
): boolean {
	if (!recordedStartedAt || !actualStartedAt) return false;
	return (
		Math.abs(recordedStartedAt.getTime() - actualStartedAt.getTime()) <= START_TIME_TOLERANCE_MS
	);
}

/** ps でプロセスの開始時刻を調べる */
export function createPsProcessInspector(): ProcessInspector {
	return {
		startTime(pid) {
			if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
			return new Promise((resolve) => {
				execFile(
					PS_PATH,
					['-o', 'lstart=', '-p', String(pid)],
					// 曜日・月の表記を固定する。時刻はサーバーと同じタイムゾーンで解釈する
					{
						env: { LC_ALL: 'C', ...(process.env.TZ ? { TZ: process.env.TZ } : {}) },
						timeout: 5_000,
					},
					(error, stdout) => {
						// プロセスが無い場合、ps は終了コード 1 を返す
						resolve(error ? null : parsePsStartTime(stdout));
					},
				);
			});
		},
	};
}

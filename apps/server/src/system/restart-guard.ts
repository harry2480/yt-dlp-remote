import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 再起動ループの抑制（要件定義 §16.1）。
 * 異常終了のときだけ 30 秒おいて再起動するのは launchd（KeepAlive の SuccessfulExit=false と
 * ThrottleInterval=30）が行う。回数は launchd では数えられないため、アプリが起動時に数える。
 *
 * - 起動のたびに起動日時を状態ファイル（runtime/restart-history.json）に追記する
 * - 正常に停止したら記録を消す。残っている記録は「正常に停止しなかった起動」＝異常終了の回数になる
 * - 直近 10 分間に異常終了が 5 回あれば、起動をやめる。呼び出し側は理由をログに残し、
 *   終了コード 0 で終わる（launchd は再起動しない）
 * - 起動をやめたときは記録を消す。次に利用者やログインで起動したときは、通常どおり起動する
 *
 * 異常終了した日時は分からないため、その起動の日時で数える。
 */

/** 数える期間（10 分） */
const RESTART_WINDOW_MS = 10 * 60_000;
/** この回数の異常終了が期間内にあれば、起動をやめる */
const MAX_ABNORMAL_EXITS = 5;

const HISTORY_FILE = 'restart-history.json';

type RestartDecision =
	/** 起動する。history は保存する記録（今回の起動を含む） */
	| { action: 'start'; history: number[] }
	/** 起動をやめる。abnormalExits は期間内の異常終了の回数 */
	| { action: 'stop'; abnormalExits: number; history: number[] };

/**
 * 記録と現在時刻から、起動するかを決める（純粋関数）。
 * 期間外の記録と、未来の日時の記録（時計が戻った場合など）は数えずに捨てる
 */
export function decideRestart(input: {
	previousStarts: readonly number[];
	now: number;
	windowMs?: number;
	maxAbnormalExits?: number;
}): RestartDecision {
	const windowMs = input.windowMs ?? RESTART_WINDOW_MS;
	const max = input.maxAbnormalExits ?? MAX_ABNORMAL_EXITS;
	const recent = input.previousStarts
		.filter((startedAt) => startedAt <= input.now && input.now - startedAt < windowMs)
		.sort((a, b) => a - b);
	if (recent.length >= max) {
		return { action: 'stop', abnormalExits: recent.length, history: [] };
	}
	return { action: 'start', history: [...recent, input.now] };
}

/** 状態ファイルの内容を読む。形式が正しくなければ null（純粋関数） */
export function parseRestartHistory(text: string): number[] | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const starts = (value as { starts?: unknown }).starts;
	if (!Array.isArray(starts)) return null;
	const parsed: number[] = [];
	for (const item of starts) {
		if (typeof item !== 'string') return null;
		const time = Date.parse(item);
		if (Number.isNaN(time)) return null;
		parsed.push(time);
	}
	return parsed;
}

function serialize(history: readonly number[]): string {
	return JSON.stringify({ starts: history.map((time) => new Date(time).toISOString()) });
}

function historyFile(runtimeDirectory: string): string {
	return path.join(runtimeDirectory, HISTORY_FILE);
}

/** 書きかけのファイルが残らないよう、一時ファイルに書いてから置き換える */
function writeHistory(runtimeDirectory: string, history: readonly number[]): void {
	mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
	const file = historyFile(runtimeDirectory);
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, serialize(history), { mode: 0o600 });
	chmodSync(temporary, 0o600);
	renameSync(temporary, file);
}

/** 状態ファイルの大きさの上限 */
const MAX_HISTORY_BYTES = 64 * 1024;

/**
 * 起動時に呼ぶ。記録を読んで起動するかを決め、決めた結果の記録を保存する。
 * 記録が壊れていれば空として扱い、corrupt を true にする（呼び出し側が警告を残す）
 */
export function checkRestartGuard(
	runtimeDirectory: string,
	now: Date = new Date(),
): RestartDecision & { corrupt: boolean } {
	let previousStarts: number[] = [];
	let corrupt = false;
	let text: string | null = null;
	try {
		// 記録は数十件の時刻だけなので、大きすぎるファイルは読まずに壊れているとみなす
		if (statSync(historyFile(runtimeDirectory)).size > MAX_HISTORY_BYTES) corrupt = true;
		else text = readFileSync(historyFile(runtimeDirectory), 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	if (text !== null) {
		const parsed = parseRestartHistory(text);
		if (parsed === null) corrupt = true;
		else previousStarts = parsed;
	}
	const decision = decideRestart({ previousStarts, now: now.getTime() });
	writeHistory(runtimeDirectory, decision.history);
	return { ...decision, corrupt };
}

/** 正常に停止したときに呼ぶ。記録を消し、異常終了の回数を数え直す */
export function recordCleanExit(runtimeDirectory: string): void {
	writeHistory(runtimeDirectory, []);
}

export const RESTART_GUARD_LIMITS = {
	windowMinutes: RESTART_WINDOW_MS / 60_000,
	maxAbnormalExits: MAX_ABNORMAL_EXITS,
} as const;

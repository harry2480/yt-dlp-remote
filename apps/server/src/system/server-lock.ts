import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
	createPsProcessInspector,
	isSameProcess,
	type ProcessInspector,
} from '../recording/process-identity';

/**
 * サーバーが動いていることを示す印（runtime/server-<PID>.json）。
 * DB の復元などのローカルコマンドが、動いているサーバーの DB を差し替えないために使う。
 * PID は再利用されるため、記録したプロセス開始時刻と照合する（CLAUDE.md）。
 * 二重起動した側が、動いている側の印を上書きしないよう、PID ごとのファイルにする
 */

const LOCK_PATTERN = /^server-(\d+)\.json$/;

type LockContent = { pid: number; startedAt: string | null };

function lockFile(runtimeDirectory: string, pid: number): string {
	return path.join(runtimeDirectory, `server-${pid}.json`);
}

/** 起動の初め（DB を開く前）に呼ぶ。終了時に呼ぶ関数を返す */
export async function acquireServerLock(
	runtimeDirectory: string,
	inspector: ProcessInspector = createPsProcessInspector(),
	pid = process.pid,
): Promise<() => void> {
	mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
	const self = await inspector.inspect(pid);
	const content: LockContent = {
		pid,
		startedAt: self.state === 'running' ? self.startedAt.toISOString() : null,
	};
	const file = lockFile(runtimeDirectory, pid);
	writeFileSync(file, JSON.stringify(content), { mode: 0o600 });
	chmodSync(file, 0o600);
	return () => {
		try {
			unlinkSync(file);
		} catch {
			// 既に無ければよい
		}
	};
}

type LockState = { pid: number; state: 'running' | 'stopped' | 'unknown' };

/** 印ごとに、そのサーバーがまだ動いているかを調べる */
async function inspectLocks(
	runtimeDirectory: string,
	inspector: ProcessInspector,
): Promise<LockState[]> {
	if (!existsSync(runtimeDirectory)) return [];
	const states: LockState[] = [];
	for (const name of readdirSync(runtimeDirectory)) {
		const match = LOCK_PATTERN.exec(name);
		if (!match) continue;
		let content: LockContent;
		try {
			content = JSON.parse(readFileSync(path.join(runtimeDirectory, name), 'utf8')) as LockContent;
		} catch {
			states.push({ pid: Number(match[1]), state: 'unknown' });
			continue;
		}
		if (!Number.isInteger(content.pid) || content.pid <= 0) {
			states.push({ pid: Number(match[1]), state: 'unknown' });
			continue;
		}
		const actual = await inspector.inspect(content.pid);
		if (actual.state === 'not_found') {
			states.push({ pid: content.pid, state: 'stopped' });
		} else if (actual.state === 'error' || content.startedAt === null) {
			states.push({ pid: content.pid, state: 'unknown' });
		} else {
			// PID が再利用されていれば、別のプロセス（印を残したサーバーは異常終了している）
			const same = isSameProcess(new Date(content.startedAt), actual.startedAt);
			states.push({ pid: content.pid, state: same ? 'running' : 'stopped' });
		}
	}
	return states;
}

/**
 * 印を残したサーバーのうち、まだ動いているものがあるか。
 * 調べられない場合（ps の失敗・開始時刻が無い）は、動いているとみなす（DB を差し替えない側に倒す）
 */
export async function serverLockHeld(
	runtimeDirectory: string,
	inspector: ProcessInspector = createPsProcessInspector(),
): Promise<boolean> {
	const states = await inspectLocks(runtimeDirectory, inspector);
	return states.some((lock) => lock.state !== 'stopped');
}

/** 開始時刻まで一致した、動いているサーバーの PID と、調べられなかった印があるか（診断で使う） */
export async function runningServers(
	runtimeDirectory: string,
	inspector: ProcessInspector = createPsProcessInspector(),
): Promise<{ pids: number[]; uncertain: boolean }> {
	const states = await inspectLocks(runtimeDirectory, inspector);
	return {
		pids: states.filter((lock) => lock.state === 'running').map((lock) => lock.pid),
		uncertain: states.some((lock) => lock.state === 'unknown'),
	};
}

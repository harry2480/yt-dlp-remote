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

/**
 * 印を残したサーバーのうち、まだ動いているものがあるか。
 * 調べられない場合（ps の失敗・開始時刻が無い）は、動いているとみなす（DB を差し替えない側に倒す）
 */
export async function serverLockHeld(
	runtimeDirectory: string,
	inspector: ProcessInspector = createPsProcessInspector(),
): Promise<boolean> {
	if (!existsSync(runtimeDirectory)) return false;
	for (const name of readdirSync(runtimeDirectory)) {
		if (!LOCK_PATTERN.test(name)) continue;
		let content: LockContent;
		try {
			content = JSON.parse(readFileSync(path.join(runtimeDirectory, name), 'utf8')) as LockContent;
		} catch {
			return true;
		}
		if (!Number.isInteger(content.pid) || content.pid <= 0) return true;
		const actual = await inspector.inspect(content.pid);
		if (actual.state === 'not_found') continue;
		if (actual.state === 'error' || content.startedAt === null) return true;
		// PID が再利用されていれば、別のプロセス（印を残したサーバーは異常終了している）
		if (isSameProcess(new Date(content.startedAt), actual.startedAt)) return true;
	}
	return false;
}

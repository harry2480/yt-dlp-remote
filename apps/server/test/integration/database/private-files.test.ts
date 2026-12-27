import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveAppPaths } from '../../../src/config/paths';
import { openDatabase } from '../../../src/database/client';
import { openPrivateDatabase } from '../../../src/database/private-files';

function mode(file: string): number {
	return statSync(file).mode & 0o777;
}

describe('データディレクトリと DB ファイルの権限（docs/security.md §8）', () => {
	let base: string;
	let paths: ReturnType<typeof resolveAppPaths>;

	beforeEach(() => {
		base = mkdtempSync(path.join(tmpdir(), 'livekeeper-perm-'));
		paths = resolveAppPaths({ LIVEKEEPER_DATA_DIR: path.join(base, 'data') });
	});

	afterEach(() => {
		rmSync(base, { recursive: true, force: true });
	});

	it('新しく作るときは、データのルートと database/ を 0700、DB と -wal・-shm を 0600 にする', () => {
		const handle = openPrivateDatabase(paths);
		try {
			handle.sqlite.exec('CREATE TABLE t (v TEXT); INSERT INTO t VALUES (1);');
			expect(mode(paths.dataRoot)).toBe(0o700);
			expect(mode(path.dirname(paths.databaseFile))).toBe(0o700);
			expect(mode(paths.databaseFile)).toBe(0o600);
			for (const suffix of ['-wal', '-shm']) {
				const file = `${paths.databaseFile}${suffix}`;
				expect(existsSync(file)).toBe(true);
				expect(mode(file)).toBe(0o600);
			}
		} finally {
			handle.close();
		}
	});

	it('既存の 0755 のディレクトリと 0644 の DB・-wal・-shm も絞る', () => {
		const databaseDirectory = path.dirname(paths.databaseFile);
		mkdirSync(databaseDirectory, { recursive: true });
		chmodSync(paths.dataRoot, 0o755);
		chmodSync(databaseDirectory, 0o755);
		// 前のプロセスが開いたまま（-wal・-shm が残っている状態）を作る
		const previous = openDatabase(paths.databaseFile);
		try {
			previous.sqlite.exec('CREATE TABLE t (v TEXT); INSERT INTO t VALUES (1);');
			const files = ['', '-wal', '-shm'].map((suffix) => `${paths.databaseFile}${suffix}`);
			for (const file of files) {
				expect(existsSync(file)).toBe(true);
				chmodSync(file, 0o644);
			}

			const handle = openPrivateDatabase(paths);
			try {
				expect(mode(paths.dataRoot)).toBe(0o700);
				expect(mode(databaseDirectory)).toBe(0o700);
				for (const file of files) expect(mode(file), file).toBe(0o600);
				// 中身はそのまま読める
				expect(handle.sqlite.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 1 });
			} finally {
				handle.close();
			}
		} finally {
			previous.close();
		}
	});

	it('-wal・-shm が無ければ DB 本体だけを絞り、失敗しない', () => {
		const databaseDirectory = path.dirname(paths.databaseFile);
		mkdirSync(databaseDirectory, { recursive: true });
		openDatabase(paths.databaseFile).close();
		chmodSync(paths.databaseFile, 0o644);
		expect(existsSync(`${paths.databaseFile}-wal`)).toBe(false);

		const handle = openPrivateDatabase(paths);
		handle.close();
		expect(mode(paths.databaseFile)).toBe(0o600);
	});
});

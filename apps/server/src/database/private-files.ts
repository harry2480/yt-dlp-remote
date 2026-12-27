import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { type DatabaseHandle, openDatabase } from './client';

/**
 * データディレクトリと DB ファイルの権限（docs/security.md §8）。
 * DB には管理者パスワードのハッシュなどが入るため、所有者だけが読めるようにする。
 * 新しく作ったときだけでなく、既存のもの（LIVEKEEPER_DATA_DIR に既存の 0755 のディレクトリを指定した場合など）も絞る
 */

/** ディレクトリを作り、作成の有無に関係なく 0700 にする */
export function ensurePrivateDirectory(directory: string): void {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	chmodSync(directory, 0o700);
}

/** WAL モードで DB と並んで作られるファイル */
const DATABASE_SIDE_FILE_SUFFIXES = ['-wal', '-shm'] as const;

/** DB 本体と、存在する -wal・-shm を 0600 にする */
function restrictDatabaseFiles(databaseFile: string): void {
	chmodSync(databaseFile, 0o600);
	for (const suffix of DATABASE_SIDE_FILE_SUFFIXES) {
		const file = `${databaseFile}${suffix}`;
		if (existsSync(file)) chmodSync(file, 0o600);
	}
}

/**
 * データのルートと database/ を 0700 にしてから DB を開き、DB と -wal・-shm を 0600 にする。
 * SQLite は -wal・-shm を DB 本体と同じ権限で作るため、開いた後に作り直されても 0600 になる
 */
export function openPrivateDatabase(paths: {
	dataRoot: string;
	databaseFile: string;
}): DatabaseHandle {
	ensurePrivateDirectory(paths.dataRoot);
	ensurePrivateDirectory(path.dirname(paths.databaseFile));
	const handle = openDatabase(paths.databaseFile);
	try {
		restrictDatabaseFiles(paths.databaseFile);
	} catch (error) {
		handle.close();
		throw error;
	}
	return handle;
}

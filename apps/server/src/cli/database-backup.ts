import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveServerConfig } from '../config/server-config';
import { backupDatabase, listBackups, parseBackupName, restoreDatabase } from '../database/backup';
import { openPrivateDatabase } from '../database/private-files';
import { exitIfRoot } from '../system/root-guard';
import { serverLockHeld } from '../system/server-lock';

/**
 * DB のバックアップ・一覧・復元（要件定義 §9.12）。Mac 上でのみ実行するローカルコマンド。
 *
 *   pnpm --filter server db:backup                 # いまの DB をバックアップする
 *   pnpm --filter server db:backup list            # バックアップの一覧
 *   pnpm --filter server db:backup restore <名前>  # バックアップから復元する（サーバーを止めてから）
 *
 * 復元するファイルは、データディレクトリの backups/ にあるこのアプリのバックアップに限る。
 */

const HEALTH_TIMEOUT_MS = 1_500;

/** サーバーが動いているか（ヘルスチェックに応答するか） */
async function serverIsRunning(host: string, port: number): Promise<boolean> {
	try {
		const res = await fetch(`http://${host}:${port}/api/v1/health`, {
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
		});
		// 何かが応答すれば、動いているとみなす
		return res.status > 0;
	} catch {
		return false;
	}
}

async function main(argv: string[]): Promise<number> {
	const config = resolveServerConfig();
	const { databaseFile, backupsDirectory } = config.paths;
	const [command = 'backup', target] = argv;

	if (command === 'list') {
		const backups = listBackups(backupsDirectory);
		if (backups.length === 0) {
			process.stdout.write(`バックアップはありません（${backupsDirectory}）。\n`);
			return 0;
		}
		for (const backup of backups) {
			process.stdout.write(`${backup.name}\t${backup.createdAt.toISOString()}\t${backup.reason}\n`);
		}
		return 0;
	}

	if (command === 'backup') {
		if (!existsSync(databaseFile)) {
			process.stderr.write(`データベースがありません: ${databaseFile}\n`);
			return 1;
		}
		// サーバーが動いていても、オンラインバックアップなので整合した内容を取れる。
		// 開くときにデータのルート・database/ を 0700、DB と -wal・-shm を 0600 に絞る（サーバーの起動時と同じ）
		const handle = openPrivateDatabase(config.paths);
		try {
			const backup = await backupDatabase(handle.sqlite, backupsDirectory, { reason: 'manual' });
			process.stdout.write(`バックアップしました: ${backup.file}\n`);
		} finally {
			handle.close();
		}
		return 0;
	}

	if (command === 'restore') {
		if (!target) {
			process.stderr.write(
				'復元するバックアップの名前を指定してください（一覧: db:backup list）。\n',
			);
			return 2;
		}
		// パスを含む指定や、このアプリのバックアップでない名前は受け付けない
		const name = path.basename(target);
		if (name !== target || !parseBackupName(name)) {
			process.stderr.write('backups/ にあるバックアップの名前だけを指定してください。\n');
			return 2;
		}
		const backupFile = path.join(backupsDirectory, name);
		if (!existsSync(backupFile)) {
			process.stderr.write(`バックアップが見つかりません: ${backupFile}\n`);
			return 1;
		}
		// 印（PID と開始時刻の照合）とヘルスチェックの両方で確かめる。応答が遅いだけのサーバーも見逃さない
		if (
			(await serverLockHeld(config.paths.runtimeDirectory)) ||
			(await serverIsRunning(config.host, config.port))
		) {
			process.stderr.write(
				'サーバーが動いています。サーバーを止めてから復元してください（docs/operations.md §7.2）。\n',
			);
			return 1;
		}
		const result = await restoreDatabase({ databaseFile, backupFile, backupsDirectory });
		process.stdout.write(`復元しました: ${result.restoredFrom}\n`);
		if (result.safetyBackup) {
			process.stdout.write(`復元前のデータベースのバックアップ: ${result.safetyBackup.file}\n`);
		}
		if (result.safetyBackupError) {
			process.stdout.write(
				`復元前のデータベースはバックアップできませんでした（${result.safetyBackupError}）。ファイルは退避してあります。\n`,
			);
		}
		for (const file of result.movedAside) {
			process.stdout.write(`復元前のファイルを退避しました: ${file}\n`);
		}
		process.stdout.write('サーバーを起動すると、必要なマイグレーションが適用されます。\n');
		return 0;
	}

	process.stderr.write(`不明なコマンドです: ${command}（backup / list / restore）\n`);
	return 2;
}

// root では実行しない（§15.9）。バックアップ・復元したファイルを root の所有にしない
exitIfRoot();
try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(`失敗しました: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}

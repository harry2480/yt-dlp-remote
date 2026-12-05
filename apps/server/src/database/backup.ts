import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { type DatabaseHandle, hasPendingMigrations, runMigrations } from './client';

/**
 * DB のバックアップと復元（要件定義 §9.12、§22.4）。
 * 稼働中の DB ファイルを単純にコピーせず、SQLite のオンラインバックアップ機能を使う。
 * バックアップは外部へ送らず、データディレクトリの backups/ にだけ置く（§2.4）。
 */

/** バックアップを取った理由。ファイル名に残す */
type BackupReason = 'scheduled' | 'pre-migration' | 'pre-restore' | 'manual';

const BACKUP_FILE_PATTERN =
	/^app-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-(scheduled|pre-migration|pre-restore|manual)\.sqlite$/;

type BackupFile = { file: string; name: string; createdAt: Date; reason: BackupReason };

function timestamp(date: Date): string {
	return date.toISOString().replace(/[-:.]/g, '');
}

/** バックアップのファイル名を読む。このアプリが作ったファイルでなければ null */
export function parseBackupName(name: string): Omit<BackupFile, 'file'> | null {
	const match = BACKUP_FILE_PATTERN.exec(name);
	if (!match) return null;
	const [, y, mo, d, h, mi, s, ms, reason] = match;
	const createdAt = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`);
	if (Number.isNaN(createdAt.getTime())) return null;
	return { name, createdAt, reason: reason as BackupReason };
}

/** バックアップの一覧（古い順） */
export function listBackups(directory: string): BackupFile[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.map((name) => {
			const parsed = parseBackupName(name);
			return parsed ? { ...parsed, file: path.join(directory, name) } : null;
		})
		.filter((entry): entry is BackupFile => entry !== null)
		.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

function ensurePrivateDirectory(directory: string): void {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	chmodSync(directory, 0o700);
}

/**
 * バックアップは元の DB と同じ WAL モードで書き出され、読むだけでも -wal・-shm ができてしまう。
 * 1 ファイルで完結するよう、ジャーナルを通常のモードに戻す
 */
function toSingleFile(file: string): void {
	const db = new Database(file, { fileMustExist: true });
	try {
		db.pragma('journal_mode = DELETE');
	} finally {
		db.close();
	}
}

/**
 * オンラインバックアップを取る。書き込み中の DB からでも整合した内容を写す。
 * 書き終えるまでは一時ファイルに書き、終わってから名前を変える（途中のファイルを一覧に出さない）
 */
export async function backupDatabase(
	source: Database.Database,
	directory: string,
	options: { reason: BackupReason; now?: Date },
): Promise<BackupFile> {
	ensurePrivateDirectory(directory);
	const createdAt = options.now ?? new Date();
	const name = `app-${timestamp(createdAt)}-${options.reason}.sqlite`;
	const file = path.join(directory, name);
	if (existsSync(file)) throw new Error(`バックアップが既にあります: ${name}`);
	const temporary = path.join(directory, `.${name}.partial`);
	try {
		await source.backup(temporary);
		toSingleFile(temporary);
		chmodSync(temporary, 0o600);
		renameSync(temporary, file);
	} catch (error) {
		if (existsSync(temporary)) unlinkSync(temporary);
		throw error;
	}
	return { file, name, createdAt, reason: options.reason };
}

/**
 * 保存期間を過ぎたバックアップを消す。消したファイル名を返す。
 * このアプリが作った名前のファイルだけを対象にし、最新の 1 件は期間を過ぎても残す
 */
export function pruneBackups(directory: string, retentionDays: number, now = new Date()): string[] {
	const backups = listBackups(directory);
	const latest = backups.at(-1);
	const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1_000;
	const removed: string[] = [];
	for (const backup of backups) {
		if (backup === latest || backup.createdAt.getTime() >= cutoff) continue;
		unlinkSync(backup.file);
		removed.push(backup.name);
	}
	return removed;
}

/** バックアップが SQLite として壊れていないか、このアプリの DB か */
export function verifyBackup(file: string): void {
	const db = new Database(file, { readonly: true, fileMustExist: true });
	try {
		const result = db.pragma('integrity_check', { simple: true });
		if (result !== 'ok')
			throw new Error(`バックアップが壊れています（integrity_check: ${String(result)}）`);
		const migrations = db
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
			.get();
		if (!migrations) throw new Error('このアプリのデータベースのバックアップではありません');
	} finally {
		db.close();
	}
}

/**
 * バックアップから DB を復元する。サーバーを止めてから実行する。
 * いまの DB は消さずに、オンラインバックアップ（pre-restore）を取ったうえで横に退避する
 */
export async function restoreDatabase(options: {
	databaseFile: string;
	backupFile: string;
	backupsDirectory: string;
	now?: Date;
}): Promise<{ restoredFrom: string; safetyBackup: BackupFile | null; movedAside: string[] }> {
	const now = options.now ?? new Date();
	verifyBackup(options.backupFile);

	let safetyBackup: BackupFile | null = null;
	if (existsSync(options.databaseFile)) {
		const current = new Database(options.databaseFile, { fileMustExist: true });
		try {
			safetyBackup = await backupDatabase(current, options.backupsDirectory, {
				reason: 'pre-restore',
				now,
			});
		} finally {
			current.close();
		}
	}

	// 復元する内容を DB と同じディレクトリの一時ファイルに書き出してから入れ替える（途中で止まっても元の DB は残る）
	const directory = path.dirname(options.databaseFile);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const staged = path.join(directory, `.restore-${timestamp(now)}.sqlite`);
	const source = new Database(options.backupFile, { readonly: true, fileMustExist: true });
	try {
		await source.backup(staged);
	} finally {
		source.close();
	}
	chmodSync(staged, 0o600);

	const movedAside: string[] = [];
	for (const suffix of ['', '-wal', '-shm']) {
		const file = `${options.databaseFile}${suffix}`;
		if (!existsSync(file)) continue;
		const aside = `${options.databaseFile}.replaced-${timestamp(now)}${suffix}`;
		renameSync(file, aside);
		movedAside.push(aside);
	}
	renameSync(staged, options.databaseFile);
	return { restoredFrom: options.backupFile, safetyBackup, movedAside };
}

/**
 * マイグレーションを適用する。未適用のものがあれば、先にバックアップを取る（§9.12）。
 * バックアップに失敗したら適用しない。取ったバックアップを返す
 */
export async function runMigrationsWithBackup(
	handle: DatabaseHandle,
	backupsDirectory: string,
	migrationsFolder?: string,
): Promise<BackupFile | null> {
	let backup: BackupFile | null = null;
	if (hasPendingMigrations(handle, migrationsFolder)) {
		backup = await backupDatabase(handle.sqlite, backupsDirectory, { reason: 'pre-migration' });
	}
	runMigrations(handle, migrationsFolder);
	return backup;
}

type Logger = {
	info: (object: object, message: string) => void;
	error: (object: object, message: string) => void;
};

/**
 * 定期バックアップ（既定 1 日 1 回・7 日保存）。
 * 最後のバックアップから間隔が過ぎていれば取り、保存期間を過ぎたものを消す。
 * 起動時と、1 時間ごとに確かめる（サーバーを止めている間に過ぎた分も取り戻す）
 */
export function createBackupScheduler(options: {
	source: Database.Database;
	directory: string;
	intervalHours: number;
	retentionDays: number;
	logger: Logger;
	checkIntervalMs?: number;
	now?: () => Date;
}) {
	const now = options.now ?? (() => new Date());
	const checkIntervalMs = options.checkIntervalMs ?? 60 * 60 * 1_000;
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> | null = null;

	async function runOnce(): Promise<void> {
		const at = now();
		const latest = listBackups(options.directory)
			.filter((backup) => backup.reason === 'scheduled')
			.at(-1);
		const due =
			!latest ||
			at.getTime() - latest.createdAt.getTime() >= options.intervalHours * 60 * 60 * 1_000;
		if (due) {
			const backup = await backupDatabase(options.source, options.directory, {
				reason: 'scheduled',
				now: at,
			});
			options.logger.info({ backup: backup.name }, 'データベースをバックアップしました');
		}
		const removed = pruneBackups(options.directory, options.retentionDays, at);
		if (removed.length > 0) {
			options.logger.info({ removed }, '保存期間を過ぎたバックアップを削除しました');
		}
	}

	function check(): Promise<void> {
		running ??= runOnce()
			.catch((error: unknown) =>
				options.logger.error(
					{ err: error, errorCode: 'DB_BACKUP_FAILED' },
					'データベースをバックアップできませんでした',
				),
			)
			.finally(() => {
				running = null;
			});
		return running;
	}

	return {
		start() {
			void check();
			timer = setInterval(() => void check(), checkIntervalMs);
			timer.unref?.();
		},
		/** 実行中のバックアップが終わるのを待ってから止める（DB を閉じる前に呼ぶ） */
		async stop() {
			if (timer) clearInterval(timer);
			timer = undefined;
			await running;
		},
		check,
	};
}

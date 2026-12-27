import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	backupDatabase,
	createBackupScheduler,
	listBackups,
	pruneBackups,
	restoreDatabase,
	runMigrationsWithBackup,
	verifyBackup,
} from '../../../src/database/backup';
import { type DatabaseHandle, openDatabase, runMigrations } from '../../../src/database/client';

/** DB のバックアップと復元（要件定義 §9.12） */

const MIGRATIONS = fileURLToPath(new URL('../../../src/database/migrations', import.meta.url));
const DAY = 24 * 60 * 60 * 1_000;

describe('DB のバックアップと復元', () => {
	let dir: string;
	let databaseFile: string;
	let backups: string;
	let handle: DatabaseHandle;

	function putSetting(target: DatabaseHandle | Database.Database, key: string, value: string) {
		const sqlite = 'sqlite' in target ? target.sqlite : target;
		sqlite
			.prepare(
				'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
			)
			.run(key, value, Date.now());
	}

	function readSetting(file: string, key: string): string | undefined {
		const db = new Database(file, { readonly: true });
		try {
			return (
				db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
					| { value: string }
					| undefined
			)?.value;
		} finally {
			db.close();
		}
	}

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), 'livekeeper-backup-'));
		databaseFile = path.join(dir, 'database', 'app.sqlite');
		backups = path.join(dir, 'backups');
		mkdirSync(path.dirname(databaseFile), { recursive: true });
		handle = openDatabase(databaseFile);
		runMigrations(handle);
	});

	afterEach(() => {
		try {
			handle.close();
		} catch {
			// 復元のテストでは先に閉じている
		}
		rmSync(dir, { recursive: true, force: true });
	});

	it('稼働中（WAL に未反映の書き込みがある）DB から整合したバックアップを取り、所有者だけが読める', async () => {
		putSetting(handle, 'default_quality', '"720p"');
		const backup = await backupDatabase(handle.sqlite, backups, { reason: 'manual' });

		expect(backup.name).toMatch(/^app-\d{8}T\d{9}Z-manual\.sqlite$/);
		expect(readSetting(backup.file, 'default_quality')).toBe('"720p"');
		expect(() => verifyBackup(backup.file)).not.toThrow();
		expect(statSync(backup.file).mode & 0o777).toBe(0o600);
		expect(statSync(backups).mode & 0o777).toBe(0o700);
		// 書き込み途中の一時ファイルを残さない。読んでも -wal・-shm ができない 1 ファイルにする
		verifyBackup(backup.file);
		expect(readdirSync(backups)).toEqual([backup.name]);
	});

	it('復元すると、いまの DB を消さずに退避し、復元前のバックアップも取る', async () => {
		putSetting(handle, 'default_quality', '"720p"');
		const backup = await backupDatabase(handle.sqlite, backups, {
			reason: 'manual',
			now: new Date('2026-12-01T00:00:00Z'),
		});
		putSetting(handle, 'default_quality', '"480p"');
		handle.close();

		const result = await restoreDatabase({
			databaseFile,
			backupFile: backup.file,
			backupsDirectory: backups,
			now: new Date('2026-12-02T00:00:00Z'),
		});

		expect(readSetting(databaseFile, 'default_quality')).toBe('"720p"');
		expect(result.safetyBackup?.reason).toBe('pre-restore');
		expect(readSetting(result.safetyBackup?.file ?? '', 'default_quality')).toBe('"480p"');
		expect(result.movedAside.length).toBeGreaterThan(0);
		for (const file of result.movedAside) expect(existsSync(file)).toBe(true);
		expect(statSync(databaseFile).mode & 0o777).toBe(0o600);

		// 復元した DB はそのまま使える
		handle = openDatabase(databaseFile);
		runMigrations(handle);
		expect(handle.sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
	});

	it('いまの DB が壊れていても、退避して復元できる', async () => {
		const backup = await backupDatabase(handle.sqlite, backups, { reason: 'manual' });
		handle.close();
		for (const suffix of ['-wal', '-shm']) rmSync(`${databaseFile}${suffix}`, { force: true });
		writeFileSync(databaseFile, Buffer.alloc(8192, 0x41));

		const result = await restoreDatabase({
			databaseFile,
			backupFile: backup.file,
			backupsDirectory: backups,
		});
		expect(result.safetyBackup).toBeNull();
		expect(result.safetyBackupError).not.toBeNull();
		expect(() => verifyBackup(databaseFile)).not.toThrow();
		// 壊れたファイルも消さずに残す
		expect(readFileSync(result.movedAside[0] ?? '').equals(Buffer.alloc(8192, 0x41))).toBe(true);
		// 一時ファイルを残さない
		expect(readdirSync(path.dirname(databaseFile)).filter((name) => name.startsWith('.'))).toEqual(
			[],
		);
	});

	it('壊れたファイルや、このアプリの DB でないファイルからは復元しない', async () => {
		const broken = path.join(dir, 'broken.sqlite');
		writeFileSync(broken, 'not a database');
		const other = path.join(dir, 'other.sqlite');
		new Database(other).exec('CREATE TABLE t (id INTEGER)').close();
		handle.close();
		const before = readFileSync(databaseFile);

		for (const backupFile of [broken, other]) {
			await expect(
				restoreDatabase({ databaseFile, backupFile, backupsDirectory: backups }),
			).rejects.toThrow();
		}
		expect(readFileSync(databaseFile).equals(before)).toBe(true);
		expect(listBackups(backups)).toEqual([]);
	});

	it('保存期間を過ぎたバックアップだけを消し、最新の 1 件とほかのファイルは残す', async () => {
		const now = new Date('2026-12-10T00:00:00Z');
		for (const daysAgo of [10, 8, 6, 1]) {
			await backupDatabase(handle.sqlite, backups, {
				reason: 'scheduled',
				now: new Date(now.getTime() - daysAgo * DAY),
			});
		}
		writeFileSync(path.join(backups, 'note.txt'), 'keep');

		const removed = pruneBackups(backups, 7, now);
		expect(removed).toHaveLength(2);
		expect(listBackups(backups)).toHaveLength(2);
		expect(existsSync(path.join(backups, 'note.txt'))).toBe(true);

		// すべてが期間を過ぎていても、最新の 1 件は残す
		expect(pruneBackups(backups, 7, new Date(now.getTime() + 30 * DAY))).toHaveLength(1);
		expect(listBackups(backups)).toHaveLength(1);
	});

	it('最新が手動のバックアップでも、最新の定期バックアップは残す（定期の間隔を崩さない）', async () => {
		const now = new Date('2026-12-10T00:00:00Z');
		await backupDatabase(handle.sqlite, backups, {
			reason: 'scheduled',
			now: new Date(now.getTime() - 3 * DAY),
		});
		await backupDatabase(handle.sqlite, backups, {
			reason: 'manual',
			now: new Date(now.getTime() - 2 * DAY),
		});
		expect(pruneBackups(backups, 1, now)).toEqual([]);
		expect(listBackups(backups).map((backup) => backup.reason)).toEqual(['scheduled', 'manual']);
	});

	it('定期バックアップは間隔が過ぎたときだけ取り、古いものを消す', async () => {
		let now = new Date('2026-12-01T00:00:00Z');
		const logger = { info: vi.fn(), error: vi.fn() };
		const scheduler = createBackupScheduler({
			source: handle.sqlite,
			directory: backups,
			intervalHours: 24,
			retentionDays: 7,
			logger,
			now: () => now,
		});

		await scheduler.check();
		expect(listBackups(backups)).toHaveLength(1);
		now = new Date(now.getTime() + 23 * 60 * 60 * 1_000);
		await scheduler.check();
		expect(listBackups(backups)).toHaveLength(1);
		now = new Date(now.getTime() + 60 * 60 * 1_000);
		await scheduler.check();
		expect(listBackups(backups)).toHaveLength(2);

		now = new Date(now.getTime() + 10 * DAY);
		await scheduler.check();
		// 新しく取った 1 件だけが残る
		expect(listBackups(backups)).toHaveLength(1);
		expect(logger.error).not.toHaveBeenCalled();
	});

	it('定期バックアップに失敗してもサーバーを止めず、エラーを記録する', async () => {
		const logger = { info: vi.fn(), error: vi.fn() };
		writeFileSync(path.join(dir, 'blocked'), '');
		const scheduler = createBackupScheduler({
			source: handle.sqlite,
			directory: path.join(dir, 'blocked', 'backups'),
			intervalHours: 24,
			retentionDays: 7,
			logger,
		});
		await expect(scheduler.check()).resolves.toBeUndefined();
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({ errorCode: 'DB_BACKUP_FAILED' }),
			expect.any(String),
		);
	});

	describe('マイグレーション前のバックアップ', () => {
		/** 最初のマイグレーションだけを含む置き場を作る（古いバージョンの DB を再現する） */
		function firstMigrationOnly(): string {
			const folder = path.join(dir, 'migrations-v1');
			cpSync(MIGRATIONS, folder, { recursive: true });
			const journalFile = path.join(folder, 'meta', '_journal.json');
			const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: unknown[] };
			journal.entries = journal.entries.slice(0, 1);
			writeFileSync(journalFile, JSON.stringify(journal));
			return folder;
		}

		it('未適用のマイグレーションがあれば、適用の前にバックアップを取る', async () => {
			const oldFile = path.join(dir, 'old.sqlite');
			const old = openDatabase(oldFile);
			runMigrations(old, firstMigrationOnly());
			putSetting(old, 'default_quality', '"720p"');

			const backup = await runMigrationsWithBackup(old, backups);
			expect(backup?.reason).toBe('pre-migration');
			// バックアップは適用前の状態（最初のマイグレーションだけ）
			const applied = new Database(backup?.file ?? '', { readonly: true });
			expect(
				(applied.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as { n: number })
					.n,
			).toBe(1);
			applied.close();
			old.close();
		});

		it('適用済みの DB と新しい DB ではバックアップを取らない', async () => {
			expect(await runMigrationsWithBackup(handle, backups)).toBeNull();
			const fresh = openDatabase(path.join(dir, 'fresh.sqlite'));
			expect(await runMigrationsWithBackup(fresh, backups)).toBeNull();
			fresh.close();
			expect(listBackups(backups)).toEqual([]);
		});
	});
});

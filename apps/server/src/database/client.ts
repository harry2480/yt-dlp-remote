import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema';

/**
 * SQLite 接続（要件定義 §9.11）。
 * WAL モードと外部キー制約を有効にして開く。
 */

export type AppDatabase = BetterSQLite3Database<typeof schema>;

export type DatabaseHandle = {
	db: AppDatabase;
	sqlite: Database.Database;
	close: () => void;
};

const MIGRATIONS_FOLDER = fileURLToPath(new URL('./migrations', import.meta.url));

/** トリガーが重複を拒否したときのエラーメッセージ */
export const ACTIVE_VIDEO_CONFLICT = 'ACTIVE_VIDEO_CONFLICT';

export function openDatabase(filePath: string): DatabaseHandle {
	const sqlite = new Database(filePath);
	sqlite.pragma('journal_mode = WAL');
	sqlite.pragma('foreign_keys = ON');
	sqlite.pragma('busy_timeout = 5000');
	sqlite.pragma('synchronous = NORMAL');
	const db = drizzle(sqlite, { schema });
	return { db, sqlite, close: () => sqlite.close() };
}

/** 未適用のマイグレーションを順に適用する */
export function runMigrations(db: AppDatabase): void {
	migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}

import { readFileSync } from 'node:fs';
import path from 'node:path';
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

/** 既定のマイグレーション置き場。ビルド成果物から実行する場合は migrationsFolder を指定する */
const DEFAULT_MIGRATIONS_FOLDER = fileURLToPath(new URL('./migrations', import.meta.url));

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

/** 読み取り専用で開く（診断用）。ファイルが無ければ例外。DB の設定やファイルを変えない */
export function openDatabaseReadOnly(filePath: string): DatabaseHandle {
	const sqlite = new Database(filePath, { readonly: true, fileMustExist: true });
	sqlite.pragma('busy_timeout = 5000');
	const db = drizzle(sqlite, { schema });
	return { db, sqlite, close: () => sqlite.close() };
}

/**
 * 未適用のマイグレーションがあるか。drizzle と同じく、適用済みの最新の時刻より新しいものを未適用とみなす。
 * まだ一度も適用していない（新しい）DB は false（バックアップするものが無いため）
 */
export function hasPendingMigrations(
	handle: DatabaseHandle,
	migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
): boolean {
	const table = handle.sqlite
		.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
		.get();
	if (!table) return false;
	const applied = handle.sqlite
		.prepare('SELECT MAX(created_at) AS last FROM __drizzle_migrations')
		.get() as { last: number | null };
	const journal = JSON.parse(
		readFileSync(path.join(migrationsFolder, 'meta', '_journal.json'), 'utf8'),
	) as { entries: { when: number }[] };
	return journal.entries.some((entry) => entry.when > (applied.last ?? 0));
}

/**
 * 未適用のマイグレーションを順に適用する。
 * drizzle-kit はテーブルを作り直すマイグレーションを生成するが、全体が 1 つのトランザクションで実行され、
 * トランザクション内では PRAGMA foreign_keys を切り替えられない。外部キー制約が有効なままだと
 * DROP TABLE が暗黙の DELETE になり参照先の行に影響するため、適用中だけ制約を外し、最後に整合性を検査する。
 */
export function runMigrations(
	handle: DatabaseHandle,
	migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
): void {
	handle.sqlite.pragma('foreign_keys = OFF');
	try {
		migrate(handle.db, { migrationsFolder });
		const violations = handle.sqlite.pragma('foreign_key_check') as unknown[];
		if (violations.length > 0) {
			throw new Error(`マイグレーション後に外部キーの不整合が ${violations.length} 件あります`);
		}
	} finally {
		handle.sqlite.pragma('foreign_keys = ON');
	}
}

/**
 * 同一動画 ID の重複（§9.11）による拒否かを判定する。
 * 経路により部分一意制約の違反とトリガーの拒否の 2 通りがあるため、まとめて判定する。
 */
export function isActiveVideoConflict(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const message = errorMessageChain(error);
	return (
		message.includes(ACTIVE_VIDEO_CONFLICT) ||
		message.includes('UNIQUE constraint failed: recordings.video_id') ||
		message.includes('UNIQUE constraint failed: schedules.video_id')
	);
}

/** drizzle は SQLite のエラーを cause に包むため、原因の連鎖をたどってメッセージを集める */
function errorMessageChain(error: Error): string {
	const messages: string[] = [];
	let current: unknown = error;
	for (let i = 0; i < 5 && current instanceof Error; i++) {
		messages.push(current.message);
		current = current.cause;
	}
	return messages.join('\n');
}

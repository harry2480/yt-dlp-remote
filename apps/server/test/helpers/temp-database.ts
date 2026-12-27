import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type DatabaseHandle, openDatabase, runMigrations } from '../../src/database/client';

/** テストごとに一時ディレクトリへ DB を作る。利用者の DB には触れない。 */
export function createTempDatabase(): DatabaseHandle & { dir: string; dispose: () => void } {
	const dir = mkdtempSync(path.join(tmpdir(), 'livekeeper-db-'));
	const handle = openDatabase(path.join(dir, 'test.sqlite'));
	runMigrations(handle);
	return {
		...handle,
		dir,
		dispose: () => {
			handle.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

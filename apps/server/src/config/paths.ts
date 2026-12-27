import os from 'node:os';
import path from 'node:path';

/**
 * アプリケーションデータの配置（要件定義 §8.1、§8.2）。
 * テストや検証用に LIVEKEEPER_DATA_DIR で置き場所を変えられる。
 */
type AppPaths = {
	dataRoot: string;
	databaseFile: string;
	backupsDirectory: string;
	runtimeDirectory: string;
};

export function resolveAppPaths(
	env: NodeJS.ProcessEnv = process.env,
	home = os.homedir(),
): AppPaths {
	const dataRoot = env.LIVEKEEPER_DATA_DIR
		? path.resolve(env.LIVEKEEPER_DATA_DIR)
		: path.join(home, 'Library', 'Application Support', 'LiveKeeper');
	return {
		dataRoot,
		databaseFile: path.join(dataRoot, 'database', 'app.sqlite'),
		backupsDirectory: path.join(dataRoot, 'backups'),
		runtimeDirectory: path.join(dataRoot, 'runtime'),
	};
}

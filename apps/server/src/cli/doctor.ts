import { existsSync } from 'node:fs';
import { resolveServerConfig } from '../config/server-config';
import { openDatabaseReadOnly } from '../database/client';
import { createDependencyChecker } from '../system/dependencies';
import { defaultDoctorDeps, formatReport, runDoctor } from '../system/doctor';
import { exitIfRoot } from '../system/root-guard';
import { runningServers } from '../system/server-lock';
import { readPowerSourceWithPmset } from '../system/sleep-prevention';

/**
 * ローカル診断コマンド（要件定義 §23.4）。Mac 上でのみ実行する。
 *
 *   pnpm --filter server run doctor
 *   scripts/doctor/doctor.sh
 *
 * 失敗した項目があれば終了コード 1 を返す。診断は読み取りだけを行い、自動修復はしない。
 */
async function main(): Promise<number> {
	const config = resolveServerConfig();
	const deps = defaultDoctorDeps(config, {
		dependencies: createDependencyChecker({ paths: config.executables }),
		openDatabase: (file) => (existsSync(file) ? openDatabaseReadOnly(file) : null),
		readPowerSource: readPowerSourceWithPmset,
		runningServers: () => runningServers(config.paths.runtimeDirectory),
	});
	const results = await runDoctor(deps);
	process.stdout.write(formatReport(results));
	return results.some((result) => result.status === 'fail') ? 1 : 0;
}

// root では実行しない（§15.9）
exitIfRoot();
main().then(
	(code) => {
		process.exitCode = code;
	},
	() => {
		process.stderr.write(
			'診断を実行できませんでした。LIVEKEEPER_ で始まる環境変数（ポート・パスの指定）が正しいかを確かめてください。\n',
		);
		process.exitCode = 2;
	},
);

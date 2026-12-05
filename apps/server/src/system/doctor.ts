import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SETTINGS, type Settings } from '@app/shared';
import type { resolveServerConfig } from '../config/server-config';
import { type DatabaseHandle, hasPendingMigrations } from '../database/client';
import { maskString } from '../logging/mask';
import { inheritedEnv } from '../recording/engine';
import { readSettings } from '../services/settings-service';
import { readVolumeStats, type VolumeStats } from '../storage/capacity';
import { STORAGE_DIRECTORIES } from '../storage/layout';
import type { DependencyChecker } from './dependencies';
import { sleepActivity } from './sleep-activity';
import { CAFFEINATE_PATH, type PowerSource, shouldPreventSleep } from './sleep-prevention';

/**
 * ローカル診断（要件定義 §23.4）。障害時に、どこが悪いかを一度で確かめる。
 * - 外部のツールはシェルを介さず、絶対パスで起動する（CLAUDE.md）
 * - 結果には状態・バージョン・パスだけを載せる。ツールの出力をそのまま表示しない。
 *   トークン・パスワード・Webhook URL などの機密情報を含めない（§23.4）
 * - 診断は読み取りだけを行い、自動修復はしない
 */

type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

type CheckResult = {
	label: string;
	status: CheckStatus;
	detail: string;
	/** 失敗・注意のときの対処の案内 */
	hint?: string;
};

type CommandResult = { ok: boolean; stdout: string };

/** LaunchAgent の識別子（docs/operations.md §1.1） */
const LAUNCH_AGENT_LABEL = 'com.local.youtube-live-recorder';

/** Tailscale の CLI の置き場所（App Store 版・Homebrew の Apple Silicon・Intel の順） */
const TAILSCALE_PATHS = [
	'/Applications/Tailscale.app/Contents/MacOS/Tailscale',
	'/opt/homebrew/bin/tailscale',
	'/usr/local/bin/tailscale',
];

/**
 * アプリ版の実行ファイルは、端末から起動されたと判断できないと GUI として起動して応答しない。
 * CLI として動かすための環境変数を渡す
 */
const TAILSCALE_CLI_ENV = { TAILSCALE_BE_CLI: '1' };

const LAUNCHCTL_PATH = '/bin/launchctl';
const PS_PATH = '/bin/ps';
const COMMAND_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 2_000;
const GB = 1024 ** 3;

type ServerConfig = ReturnType<typeof resolveServerConfig>;

export type DoctorDeps = {
	config: ServerConfig;
	nodeVersion: string;
	dependencies: DependencyChecker;
	/** 外部コマンドを実行する（シェルを介さない） */
	run: (file: string, args: string[], env?: Record<string, string>) => Promise<CommandResult>;
	/** ヘルスチェックの HTTP ステータス。応答が無ければ null */
	fetchHealth: (url: string) => Promise<number | null>;
	/** DB を読み取り専用で開く。ファイルが無ければ null */
	openDatabase: (file: string) => DatabaseHandle | null;
	volumeStats: (directory: string) => VolumeStats;
	writable: (directory: string) => boolean;
	exists: (file: string) => boolean;
	readPowerSource: () => Promise<PowerSource>;
	/** 開始時刻まで照合した、動いているサーバーの PID と、調べられなかった印があるか */
	runningServers: () => Promise<{ pids: number[]; uncertain: boolean }>;
	uid: number;
	home: string;
};

function formatGb(bytes: number): string {
	return `${(bytes / GB).toFixed(1)} GB`;
}

export function checkNode(version: string): CheckResult {
	const major = Number(/^v?(\d+)\./.exec(version)?.[1]);
	const label = 'Node.js';
	if (!Number.isInteger(major)) {
		return {
			label,
			status: 'fail',
			detail: '版を読めません',
			hint: 'node -v で版を確かめ、LTS 版（22 以降）を入れ直してください',
		};
	}
	if (major < 22) {
		return {
			label,
			status: 'fail',
			detail: `${version}（古い版です）`,
			hint: 'Node.js の LTS 版（22 以降）を入れてください（例: brew install node）',
		};
	}
	if (major % 2 === 1) {
		return {
			label,
			status: 'warn',
			detail: `${version}（LTS ではない版です）`,
			hint: 'LTS 版（偶数の版）を使ってください',
		};
	}
	return { label, status: 'ok', detail: version };
}

const TOOL_HINTS: Record<string, string> = {
	'yt-dlp': 'brew install yt-dlp で入れるか、YTLR_YTDLP_PATH に絶対パスを指定してください',
	ffmpeg: 'brew install ffmpeg で入れるか、YTLR_FFMPEG_PATH に絶対パスを指定してください',
	ffprobe: 'brew install ffmpeg で入れるか、YTLR_FFPROBE_PATH に絶対パスを指定してください',
};

const TOOL_LABELS: Record<string, string> = {
	'yt-dlp': 'yt-dlp',
	ffmpeg: 'FFmpeg',
	ffprobe: 'FFprobe',
};

async function checkTools(deps: DoctorDeps): Promise<CheckResult[]> {
	const { items: infos } = await deps.dependencies.check();
	return infos.map((info) => {
		const label = TOOL_LABELS[info.name] ?? info.name;
		if (info.status === 'available') {
			return { label, status: 'ok', detail: `${info.version}（${info.path}）` };
		}
		return {
			label,
			status: 'fail',
			detail:
				info.status === 'not_configured'
					? '見つかりません'
					: `実行できません（${info.path ?? '不明'}）`,
			hint: TOOL_HINTS[info.name],
		};
	});
}

type DatabaseState = {
	result: CheckResult;
	settings: Settings | null;
	handle: DatabaseHandle | null;
};

function checkDatabase(deps: DoctorDeps): DatabaseState {
	const label = 'SQLite';
	const file = deps.config.paths.databaseFile;
	let handle: DatabaseHandle | null;
	try {
		handle = deps.openDatabase(file);
	} catch {
		return {
			result: {
				label,
				status: 'fail',
				detail: `開けません（${file}）`,
				hint: 'ファイルの権限を確かめてください。壊れている場合は db:backup restore でバックアップから戻せます',
			},
			settings: null,
			handle: null,
		};
	}
	if (!handle) {
		return {
			result: {
				label,
				status: 'fail',
				detail: `データベースがありません（${file}）`,
				hint: 'サーバーを一度起動すると作られます（pnpm --filter server start）',
			},
			settings: null,
			handle: null,
		};
	}
	try {
		const { version } = handle.sqlite.prepare('SELECT sqlite_version() AS version').get() as {
			version: string;
		};
		const check = handle.sqlite.pragma('quick_check', { simple: true });
		if (check !== 'ok') {
			return {
				result: {
					label,
					status: 'fail',
					detail: `${version}、整合性の確認に失敗しました`,
					hint: 'サーバーを止めてから db:backup restore でバックアップから戻してください（docs/operations.md §7.2）',
				},
				settings: null,
				handle,
			};
		}
		const pending = hasPendingMigrations(handle);
		const settings = readSettings({ db: handle.db });
		return {
			result: pending
				? {
						label,
						status: 'warn',
						detail: `${version}、未適用のマイグレーションがあります`,
						hint: 'サーバーを再起動すると、バックアップを取ってから適用します',
					}
				: { label, status: 'ok', detail: `${version}、整合性 OK（${file}）` },
			settings,
			handle,
		};
	} catch {
		return {
			result: {
				label,
				status: 'fail',
				detail: `読めません（${file}）`,
				hint: 'サーバーを再起動して、マイグレーションを適用してください',
			},
			settings: null,
			handle,
		};
	}
}

function checkStorage(deps: DoctorDeps): CheckResult {
	const label = '保存先の書き込み権限';
	const root = deps.config.storageRoot;
	if (!deps.exists(root)) {
		return {
			label,
			status: 'warn',
			detail: `保存先がまだありません（${root}）`,
			hint: 'サーバーを起動すると作られます。作られない場合は親ディレクトリの権限を確かめてください',
		};
	}
	const directories = [root, ...STORAGE_DIRECTORIES.map((name) => path.join(root, name))].filter(
		(directory) => deps.exists(directory),
	);
	const denied = directories.filter((directory) => !deps.writable(directory));
	if (denied.length > 0) {
		return {
			label,
			status: 'fail',
			detail: `書き込めません: ${denied.join('、')}`,
			hint: 'ディレクトリの所有者と権限を確かめてください（ls -ld で確認できます）',
		};
	}
	return { label, status: 'ok', detail: root };
}

/** 保存先が無ければ、いちばん近い既存の親で空き容量を調べる */
function existingAncestor(deps: DoctorDeps, directory: string): string {
	let current = directory;
	while (!deps.exists(current)) {
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return current;
}

function checkDisk(deps: DoctorDeps, settings: Settings | null): CheckResult {
	const label = 'ディスク空き容量';
	// DB を読めなければ既定の最低空き容量で判定する
	const minimum = settings?.minimum_free_disk ?? DEFAULT_SETTINGS.minimum_free_disk;
	const stats = deps.volumeStats(existingAncestor(deps, deps.config.storageRoot));
	const detail = `空き ${formatGb(stats.freeBytes)} / 全体 ${formatGb(stats.totalBytes)}`;
	const withMinimum = `${detail}（最低空き容量 ${formatGb(minimum)}）`;
	if (stats.freeBytes < minimum) {
		return {
			label,
			status: 'fail',
			detail: withMinimum,
			hint: '最低空き容量を下回ると録画を始めません。不要な録画を削除するか、保存先を変えてください',
		};
	}
	if (stats.freeBytes < minimum * 2) {
		return {
			label,
			status: 'warn',
			detail: withMinimum,
			hint: '空き容量が少なくなっています。不要な録画を削除してください',
		};
	}
	return { label, status: 'ok', detail: withMinimum };
}

/** `tailscale serve status --json` に、このサーバーのポートへ転送する設定があるか */
export function serveTargetsPort(output: string, port: number): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {
		return false;
	}
	const targets = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
	const web = (parsed as { Web?: Record<string, { Handlers?: Record<string, unknown> }> }).Web;
	for (const site of Object.values(web ?? {})) {
		for (const handler of Object.values(site.Handlers ?? {})) {
			const proxy = (handler as { Proxy?: unknown }).Proxy;
			if (typeof proxy !== 'string') continue;
			// 例: "http://127.0.0.1:3000"・"127.0.0.1:3000"・"3000"
			const target = proxy.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
			if (targets.has(target) || target === String(port)) return true;
		}
	}
	return false;
}

async function checkTailscale(deps: DoctorDeps): Promise<CheckResult[]> {
	const binary = TAILSCALE_PATHS.find((file) => deps.exists(file));
	if (!binary) {
		return [
			{
				label: 'Tailscale',
				status: 'fail',
				detail: '見つかりません',
				hint: 'Tailscale をインストールしてログインしてください（docs/setup.md）',
			},
		];
	}
	const status = await deps.run(binary, ['status', '--json'], TAILSCALE_CLI_ENV);
	let backendState: string | null = null;
	try {
		// 出力には IP アドレスや認証 URL も含まれるため、接続状態だけを取り出す
		const value = (JSON.parse(status.stdout) as { BackendState?: unknown }).BackendState;
		backendState = typeof value === 'string' && /^[A-Za-z]{1,32}$/.test(value) ? value : null;
	} catch {
		backendState = null;
	}
	if (backendState !== 'Running') {
		return [
			{
				label: 'Tailscale',
				status: 'fail',
				detail: backendState ? `接続していません（${backendState}）` : '状態を読めません',
				hint: 'Tailscale のアプリでログインし、接続してください',
			},
		];
	}
	const serve = await deps.run(binary, ['serve', 'status', '--json'], TAILSCALE_CLI_ENV);
	const port = deps.config.port;
	return [
		{ label: 'Tailscale', status: 'ok', detail: '接続中' },
		serve.ok && serveTargetsPort(serve.stdout, port)
			? { label: 'Tailscale Serve', status: 'ok', detail: `ポート ${port} を公開しています` }
			: {
					label: 'Tailscale Serve',
					status: 'warn',
					detail: `ポート ${port} を公開する設定が見つかりません`,
					hint: `iPhone から使うには tailscale serve --bg ${port} を実行してください（docs/setup.md）`,
				},
	];
}

async function checkWebServer(deps: DoctorDeps): Promise<CheckResult> {
	const label = 'Web サーバー';
	const url = `http://${deps.config.host}:${deps.config.port}/api/v1/health`;
	const status = await deps.fetchHealth(url);
	if (status === 200) return { label, status: 'ok', detail: `応答あり（${url}）` };
	if (status === null) {
		return {
			label,
			status: 'fail',
			detail: `応答がありません（${url}）`,
			hint: `LaunchAgent で動かしている場合は launchctl kickstart -k gui/${deps.uid}/${LAUNCH_AGENT_LABEL}、手動の場合は pnpm --filter server start で起動してください`,
		};
	}
	return {
		label,
		status: 'fail',
		detail: `異常な応答です（HTTP ${status}）`,
		hint: 'アプリケーションログ（docs/operations.md §8.3）を確認してください',
	};
}

/** `launchctl print` の出力から、状態・PID・最後の終了コードだけを取り出す（環境変数などは読まない） */
export function parseLaunchctlPrint(output: string): {
	state: string | null;
	pid: number | null;
	lastExitCode: string | null;
} {
	const state = /^\s*state = ([a-z][a-z ]{0,31}?)\s*$/m.exec(output)?.[1] ?? null;
	const pid = /^\s*pid = (\d+)\s*$/m.exec(output)?.[1];
	// 例: "last exit code = 78: EX_CONFIG"・"(never exited)"。数値の部分だけを読む
	const lastExitCode = /^\s*last exit code = (-?\d+|\(never exited\))/m.exec(output)?.[1] ?? null;
	return { state, pid: pid === undefined ? null : Number(pid), lastExitCode };
}

async function checkLaunchAgent(deps: DoctorDeps): Promise<CheckResult> {
	const label = 'LaunchAgent';
	const plist = path.join(deps.home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`);
	if (!deps.exists(plist)) {
		return {
			label,
			status: 'warn',
			detail: '登録されていません',
			hint: '常駐させるには scripts/install/install-launchagent.sh で plist を作り、LaunchAgent を登録してください（docs/setup.md §2.2）。手動で起動して使う場合はこのままで構いません',
		};
	}
	const result = await deps.run(LAUNCHCTL_PATH, ['print', `gui/${deps.uid}/${LAUNCH_AGENT_LABEL}`]);
	const loadHint = `launchctl bootstrap gui/${deps.uid} ${plist} で読み込んでください`;
	if (!result.ok) {
		return { label, status: 'fail', detail: '読み込まれていません', hint: loadHint };
	}
	const parsed = parseLaunchctlPrint(result.stdout);
	if (parsed.state === 'running') {
		return { label, status: 'ok', detail: `動作中（PID ${parsed.pid ?? '不明'}）` };
	}
	return {
		label,
		status: 'fail',
		detail: `止まっています（状態 ${parsed.state ?? '不明'}、最後の終了コード ${parsed.lastExitCode ?? '不明'}）`,
		hint: `launchctl kickstart -k gui/${deps.uid}/${LAUNCH_AGENT_LABEL} で起動し、続けて止まる場合はアプリケーションログを確認してください（10 分間に 5 回異常終了して起動をやめた場合は RESTART_LOOP_DETECTED が残ります）`,
	};
}

const SLEEP_MODE_LABELS: Record<Settings['prevent_sleep_on_ac'], string> = {
	always: '常に防ぐ',
	scheduled_or_recording: '予約・録画があるとき',
	recording_only: '録画中のみ',
	never: '防がない',
};

/** ps の出力から、指定したサーバーを見守る caffeinate があるか */
export function hasCaffeinateFor(psOutput: string, pids: number[]): boolean {
	const pattern = new RegExp(
		`^\\s*\\d+\\s+${CAFFEINATE_PATH.replace(/\//g, '\\/')} -i -w (\\d+)\\s*$`,
	);
	return psOutput.split('\n').some((line) => {
		const match = pattern.exec(line);
		return match !== null && pids.includes(Number(match[1]));
	});
}

async function checkSleepPrevention(
	deps: DoctorDeps,
	settings: Settings | null,
	handle: DatabaseHandle | null,
): Promise<CheckResult> {
	const label = 'スリープ防止';
	if (!settings || !handle) {
		return { label, status: 'skip', detail: 'データベースを読めないため確認しません' };
	}
	const power = await deps.readPowerSource();
	const mode = SLEEP_MODE_LABELS[settings.prevent_sleep_on_ac];
	const powerLabel =
		power.onBattery === true
			? 'バッテリー'
			: power.onBattery === false
				? '電源アダプタ'
				: '電源不明';
	const summary = `設定 ${mode}、${powerLabel}`;
	const { pids, uncertain } = await deps.runningServers();
	if (pids.length === 0 && uncertain) {
		return {
			label,
			status: 'warn',
			detail: `${summary}（サーバーが動いているかを調べられません）`,
			hint: 'しばらくしてから再度実行してください。続く場合は runtime/ の server-*.json を確認してください',
		};
	}
	if (pids.length === 0) {
		return {
			label,
			status: 'skip',
			detail: `${summary}（サーバーが動いていないため確認しません）`,
		};
	}
	const expected = shouldPreventSleep(
		{ mode: settings.prevent_sleep_on_ac, preventOnBattery: settings.prevent_sleep_on_battery },
		power,
		sleepActivity(handle.db),
	);
	const ps = await deps.run(PS_PATH, ['-A', '-o', 'pid=,command=']);
	if (!ps.ok) return { label, status: 'warn', detail: `${summary}、プロセスを調べられません` };
	const active = hasCaffeinateFor(ps.stdout, pids);
	if (active === expected) {
		return { label, status: 'ok', detail: `${summary}、${active ? '防止中' : '防止していません'}` };
	}
	return {
		label,
		status: 'warn',
		detail: `${summary}、${active ? '防止中' : '防止していません'}（想定は${expected ? '防止中' : '防止なし'}）`,
		hint: '状態の切り替え中の可能性があります。続く場合はアプリケーションログの caffeinate の警告を確認してください',
	};
}

/** すべての項目を診断する。項目ごとの失敗で全体を止めない */
export async function runDoctor(deps: DoctorDeps): Promise<CheckResult[]> {
	const guard = async (label: string, check: () => Promise<CheckResult[]> | CheckResult[]) => {
		try {
			return await check();
		} catch {
			return [
				{
					label,
					status: 'fail',
					detail: '確認中にエラーが起きました',
					hint: 'もう一度実行し、続く場合はアプリケーションログ（docs/operations.md §8.3）を確認してください',
				} as CheckResult,
			];
		}
	};
	const results: CheckResult[] = [checkNode(deps.nodeVersion)];
	results.push(...(await guard('依存ツール', () => checkTools(deps))));
	const database = checkDatabase(deps);
	results.push(database.result);
	try {
		results.push(...(await guard('保存先の書き込み権限', () => [checkStorage(deps)])));
		results.push(...(await guard('ディスク空き容量', () => [checkDisk(deps, database.settings)])));
		results.push(...(await guard('Tailscale', () => checkTailscale(deps))));
		results.push(...(await guard('Web サーバー', async () => [await checkWebServer(deps)])));
		results.push(...(await guard('LaunchAgent', async () => [await checkLaunchAgent(deps)])));
		results.push(
			...(await guard('スリープ防止', async () => [
				await checkSleepPrevention(deps, database.settings, database.handle),
			])),
		);
	} finally {
		database.handle?.close();
	}
	return results;
}

const STATUS_LABELS: Record<CheckStatus, string> = {
	ok: 'OK  ',
	warn: '注意',
	fail: '失敗',
	skip: '省略',
};

/** 画面に出す形にする。念のため、機密情報らしい文字列を最後にマスキングする */
export function formatReport(results: CheckResult[]): string {
	const lines = ['YouTube Live Recorder 診断', ''];
	for (const result of results) {
		lines.push(`[${STATUS_LABELS[result.status]}] ${result.label}: ${result.detail}`);
		if (result.hint && (result.status === 'fail' || result.status === 'warn')) {
			lines.push(`       対処: ${result.hint}`);
		}
	}
	const count = (status: CheckStatus) =>
		results.filter((result) => result.status === status).length;
	lines.push(
		'',
		`結果: OK ${count('ok')} / 注意 ${count('warn')} / 失敗 ${count('fail')} / 省略 ${count('skip')}`,
	);
	return `${maskString(lines.join('\n'))}\n`;
}

/** 実際の環境で使う依存 */
export function defaultDoctorDeps(
	config: ServerConfig,
	overrides: Pick<
		DoctorDeps,
		'dependencies' | 'openDatabase' | 'readPowerSource' | 'runningServers'
	>,
): DoctorDeps {
	return {
		config,
		nodeVersion: process.version,
		run: (file, args, env) =>
			new Promise((resolve) => {
				execFile(
					file,
					args,
					{
						env: { ...inheritedEnv(), LC_ALL: 'C', ...env },
						timeout: COMMAND_TIMEOUT_MS,
						shell: false,
						maxBuffer: 4 * 1024 * 1024,
					},
					(error, stdout) => resolve({ ok: !error, stdout: String(stdout) }),
				);
			}),
		fetchHealth: async (url) => {
			try {
				const res = await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
				return res.status;
			} catch {
				return null;
			}
		},
		volumeStats: readVolumeStats,
		writable: (directory) => {
			try {
				accessSync(directory, constants.W_OK);
				return true;
			} catch {
				return false;
			}
		},
		exists: existsSync,
		uid: os.userInfo().uid,
		home: os.homedir(),
		...overrides,
	};
}

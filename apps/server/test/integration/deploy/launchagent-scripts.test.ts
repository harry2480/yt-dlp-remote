import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * セットアップ・LaunchAgent の生成・アンインストールのスクリプト（要件定義 §16.1、§22）。
 * 実際の ~/Library/LaunchAgents やホームディレクトリは変更せず、launchctl も実行しない。
 * 一時ディレクトリを HOME にし、置き場所を環境変数で差し替え、launchctl・pnpm などは
 * 呼び出しを記録するだけの偽物を PATH の先頭に置く。
 * launchd が plist をどう扱うか（再起動の間隔など）は実機で確かめる（#58）
 */

const REPO_DIR = path.resolve(import.meta.dirname, '../../../../..');
const SERVER_DIR = path.join(REPO_DIR, 'apps', 'server');
const LABEL = 'com.local.livekeeper';
const MARKER = '.livekeeper';
const UID = String(os.userInfo().uid);
const AUTH_SECRET = 'https://login.tailscale.com/a/AUTHSECRET123';

type Run = { status: number | null; stdout: string; stderr: string };

let root: string;
let bin: string;
let callLog: string;
let env: NodeJS.ProcessEnv;

function writeExecutable(file: string, content: string): void {
	writeFileSync(file, content);
	chmodSync(file, 0o755);
}

/** 呼ばれた引数を記録するだけの偽のコマンド */
function fakeCommand(name: string, body = 'exit 0'): void {
	writeExecutable(
		path.join(bin, name),
		`#!/bin/bash\nprintf '%s %s\\n' "${name}" "$*" >> "${callLog}"\n${body}\n`,
	);
}

function run(script: string, args: string[] = [], input = ''): Run {
	const result = spawnSync('/bin/bash', [path.join(REPO_DIR, script), ...args], {
		cwd: root,
		env,
		input,
		encoding: 'utf8',
		timeout: 60_000,
	});
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function calls(): string[] {
	if (!existsSync(callLog)) return [];
	return readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean);
}

const agentsDir = () => path.join(root, 'agents');
const plistFile = () => path.join(agentsDir(), `${LABEL}.plist`);
const dataDir = () => path.join(root, 'data');
const logDir = () => path.join(root, 'logs');
const recordingsDir = () => path.join(root, 'recordings');

/** plist の key の直後の値（XML のまま） */
function plistValue(xml: string, key: string): string | undefined {
	const match = new RegExp(`<key>${key}</key>\\s*(<[^>]+/>|<(\\w+)>[\\s\\S]*?</\\2>)`).exec(xml);
	return match?.[1];
}

beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), 'livekeeper-scripts-'));
	bin = path.join(root, 'bin');
	mkdirSync(bin);
	mkdirSync(path.join(root, 'home'));
	callLog = path.join(root, 'calls.log');

	// node は本物を呼ぶ（setup が Node.js の版と Tailscale の出力を読むため）
	writeExecutable(path.join(bin, 'node'), `#!/bin/bash\nexec "${process.execPath}" "$@"\n`);
	fakeCommand('pnpm');
	fakeCommand('git');
	fakeCommand('yt-dlp');
	fakeCommand('ffmpeg');
	fakeCommand('ffprobe');
	fakeCommand(
		'uname',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: シェルの変数展開
		'case "$1" in -s) echo "${FAKE_UNAME_S:-Darwin}" ;; -m) echo arm64 ;; *) echo Darwin ;; esac',
	);
	fakeCommand(
		'launchctl',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: シェルの変数展開
		'case "$1" in print) exit "${FAKE_LAUNCHCTL_PRINT_STATUS:-113}" ;; esac',
	);
	fakeCommand(
		'tailscale',
		`echo '{"Self":{"DNSName":"mac.example.ts.net."},"AuthURL":"${AUTH_SECRET}"}'`,
	);

	env = {
		PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
		HOME: path.join(root, 'home'),
		// macOS の bash 3.2 では無効なロケールになる。全角文字が変数名に混ざらないことも確かめる
		LANG: 'C.UTF-8',
		LIVEKEEPER_DATA_DIR: dataDir(),
		LIVEKEEPER_LOG_DIR: logDir(),
		LIVEKEEPER_RECORDINGS_DIR: recordingsDir(),
		LIVEKEEPER_LAUNCH_AGENTS_DIR: agentsDir(),
		LIVEKEEPER_LAUNCHCTL: path.join(bin, 'launchctl'),
		LIVEKEEPER_TAILSCALE_PATH: path.join(bin, 'tailscale'),
		// 誤って動いているサーバーに当たらないよう、使っていないはずのポートにする
		LIVEKEEPER_PORT: '39917',
	};
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe('scripts/install/install-launchagent.sh（plist の生成）', () => {
	it('テンプレートから plist を生成し、登録はせずにコマンドを表示する', () => {
		env.LIVEKEEPER_PUBLIC_ORIGIN = 'https://mac.example.ts.net';
		const result = run('scripts/install/install-launchagent.sh');
		expect(result.stderr).toBe('');
		expect(result.status).toBe(0);

		const xml = readFileSync(plistFile(), 'utf8');
		expect(xml).not.toContain('{{');
		expect(plistValue(xml, 'Label')).toBe(`<string>${LABEL}</string>`);
		// ログイン時に起動し、異常終了のときだけ 30 秒おいて再起動する（§16.1）
		expect(plistValue(xml, 'RunAtLoad')).toBe('<true/>');
		expect(plistValue(xml, 'KeepAlive')).toMatch(
			/^<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>$/,
		);
		expect(plistValue(xml, 'ThrottleInterval')).toBe('<integer>30</integer>');
		expect(plistValue(xml, 'ExitTimeOut')).toBe('<integer>60</integer>');
		// root で動かす指定（UserName など）は書かない（§15.9）
		expect(xml).not.toContain('<key>UserName</key>');
		expect(xml).not.toContain('<key>GroupName</key>');

		// 実行ファイルとスクリプトは絶対パス
		const programArguments = plistValue(xml, 'ProgramArguments') ?? '';
		const argumentsList = [...programArguments.matchAll(/<string>([^<]*)<\/string>/g)].map(
			(match) => match[1],
		);
		expect(argumentsList).toEqual([
			path.join(bin, 'node'),
			'--import',
			'tsx',
			path.join(SERVER_DIR, 'src', 'main.ts'),
		]);
		expect(plistValue(xml, 'WorkingDirectory')).toBe(`<string>${SERVER_DIR}</string>`);

		// ログの出力先
		expect(plistValue(xml, 'StandardOutPath')).toBe(
			`<string>${path.join(logDir(), 'launchd', 'stdout.log')}</string>`,
		);
		expect(plistValue(xml, 'StandardErrorPath')).toBe(
			`<string>${path.join(logDir(), 'launchd', 'stderr.log')}</string>`,
		);
		expect(statSync(path.join(logDir(), 'launchd')).mode & 0o777).toBe(0o700);

		// 録画に使う実行ファイルを絶対パスで渡し、yt-dlp が FFmpeg を見つけられる PATH にする
		const environment = plistValue(xml, 'EnvironmentVariables') ?? '';
		expect(plistValue(environment, 'LIVEKEEPER_YTDLP_PATH')).toBe(
			`<string>${path.join(bin, 'yt-dlp')}</string>`,
		);
		expect(plistValue(environment, 'LIVEKEEPER_FFMPEG_PATH')).toBe(
			`<string>${path.join(bin, 'ffmpeg')}</string>`,
		);
		expect(plistValue(environment, 'LIVEKEEPER_FFPROBE_PATH')).toBe(
			`<string>${path.join(bin, 'ffprobe')}</string>`,
		);
		expect(plistValue(environment, 'PATH')).toBe(
			`<string>${bin}:/usr/bin:/bin:/usr/sbin:/sbin</string>`,
		);
		expect(plistValue(environment, 'LIVEKEEPER_PUBLIC_ORIGIN')).toBe(
			'<string>https://mac.example.ts.net</string>',
		);
		expect(plistValue(environment, 'LIVEKEEPER_DATA_DIR')).toBe(`<string>${dataDir()}</string>`);

		// launchd は所有者以外が書き込める plist を読まない
		expect(statSync(plistFile()).mode & 0o777).toBe(0o644);
		// 登録は利用者が行う。launchctl は呼ばない
		expect(calls().filter((line) => line.startsWith('launchctl'))).toEqual([]);
		expect(result.stdout).toContain(`launchctl bootstrap gui/${UID} "${plistFile()}"`);
	});

	it('macOS では plutil で読める plist になる', () => {
		if (!existsSync('/usr/bin/plutil')) return;
		expect(run('scripts/install/install-launchagent.sh').status).toBe(0);
		const json = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistFile()], {
			encoding: 'utf8',
		});
		expect(JSON.parse(json.stdout)).toMatchObject({
			Label: LABEL,
			RunAtLoad: true,
			KeepAlive: { SuccessfulExit: false },
			ThrottleInterval: 30,
		});
	});

	it('パスに XML の特殊文字があっても、文字参照に直して書く', () => {
		env.LIVEKEEPER_LOG_DIR = path.join(root, 'a&b<c>"d\'');
		expect(run('scripts/install/install-launchagent.sh').status).toBe(0);
		const xml = readFileSync(plistFile(), 'utf8');
		expect(plistValue(xml, 'StandardErrorPath')).toBe(
			`<string>${root}/a&amp;b&lt;c&gt;&quot;d&apos;/launchd/stderr.log</string>`,
		);
	});

	it('--load を付けたときだけ launchctl で登録し直す', () => {
		const result = run('scripts/install/install-launchagent.sh', ['--load']);
		expect(result.status).toBe(0);
		expect(calls().filter((line) => line.startsWith('launchctl'))).toEqual([
			`launchctl bootout gui/${UID}/${LABEL}`,
			`launchctl bootstrap gui/${UID} ${plistFile()}`,
		]);
	});

	it('root では実行しない', () => {
		fakeCommand('id', 'echo 0');
		const result = run('scripts/install/install-launchagent.sh', ['--load']);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('root 権限では実行できません');
		expect(existsSync(plistFile())).toBe(false);
		expect(calls().filter((line) => line.startsWith('launchctl'))).toEqual([]);
	});

	it('yt-dlp が見つからなければ警告し、plist には書かない', () => {
		env.LIVEKEEPER_YTDLP_PATH = path.join(root, 'missing', 'yt-dlp');
		const result = run('scripts/install/install-launchagent.sh');
		expect(result.status).toBe(0);
		expect(result.stderr).toContain('yt-dlp が見つかりません');
		expect(readFileSync(plistFile(), 'utf8')).not.toContain('LIVEKEEPER_YTDLP_PATH');
	});
});

describe('scripts/setup/setup.sh（初期セットアップ）', () => {
	it('§22.2 の手順を順に行い、plist を生成して登録のコマンドを表示する', () => {
		const result = run('scripts/setup/setup.sh');
		expect(result.status).toBe(0);

		// pnpm の呼び出し（依存パッケージ・ビルド・型検査・管理者設定）
		expect(calls().filter((line) => line.startsWith('pnpm'))).toEqual([
			'pnpm install --frozen-lockfile',
			'pnpm run build',
			'pnpm --filter server typecheck',
			'pnpm --filter server --silent admin:set-password',
		]);
		// 依存ツールは入れない（brew を呼ばない）。launchctl も呼ばない
		expect(calls().some((line) => line.startsWith('brew'))).toBe(false);
		expect(calls().some((line) => line.startsWith('launchctl'))).toBe(false);

		for (const dir of [dataDir(), logDir(), recordingsDir()]) {
			expect(statSync(dir).mode & 0o777).toBe(0o700);
		}
		// 設定・DB とログには印を置き、録画データの保存先には置かない
		expect(existsSync(path.join(dataDir(), MARKER))).toBe(true);
		expect(existsSync(path.join(logDir(), MARKER))).toBe(true);
		expect(existsSync(path.join(recordingsDir(), MARKER))).toBe(false);
		// Tailscale の名前から公開オリジンを決めて plist に書く。Tailscale の他の出力は表示しない
		const xml = readFileSync(plistFile(), 'utf8');
		expect(xml).toContain('<string>https://mac.example.ts.net</string>');
		expect(result.stdout).not.toContain(AUTH_SECRET);
		expect(xml).not.toContain(AUTH_SECRET);

		expect(result.stdout).toContain(`launchctl bootstrap gui/${UID}`);
		expect(result.stdout).toContain('tailscale serve --bg 39917');
		expect(result.stdout).toContain('https://mac.example.ts.net');
		// Tailscale Serve は実行しない
		expect(calls().filter((line) => line.startsWith('tailscale'))).toEqual([
			'tailscale status --json',
		]);
	});

	it('依存ツールが足りなければ導入のコマンドを表示して止まり、何も変更しない', () => {
		env.LIVEKEEPER_YTDLP_PATH = path.join(root, 'missing', 'yt-dlp');
		const result = run('scripts/setup/setup.sh');
		expect(result.status).toBe(1);
		expect(result.stdout).toContain('brew install yt-dlp');
		expect(calls().some((line) => line.startsWith('pnpm'))).toBe(false);
		expect(existsSync(dataDir())).toBe(false);
		expect(existsSync(plistFile())).toBe(false);
	});

	it('macOS 以外では止まる', () => {
		env.FAKE_UNAME_S = 'Linux';
		const result = run('scripts/setup/setup.sh');
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('macOS 専用です');
		expect(calls().some((line) => line.startsWith('pnpm'))).toBe(false);
	});

	it('サーバーが動いていれば、依存パッケージやビルド結果を入れ替える前に止まる', () => {
		// サーバーが起動時に書く印。PID はこのテストのプロセス（生きている）
		mkdirSync(path.join(dataDir(), 'runtime'), { recursive: true });
		writeFileSync(path.join(dataDir(), 'runtime', `server-${process.pid}.json`), '{}');
		const result = run('scripts/setup/setup.sh');
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('サーバーが動いているため、中止しました');
		expect(result.stdout).toContain(`launchctl bootout gui/${UID}/${LABEL}`);
		expect(calls().some((line) => line.startsWith('pnpm'))).toBe(false);
		expect(existsSync(plistFile())).toBe(false);
	});

	it('相対パスで指定した保存先は、絶対パスにして管理者設定と plist に渡す', () => {
		// 呼び出し元のディレクトリ（root）からの相対パス。スクリプトは途中でリポジトリへ移動する
		env.LIVEKEEPER_DATA_DIR = 'relative-data';
		const seen = path.join(root, 'admin-env.txt');
		fakeCommand(
			'pnpm',
			`case "$*" in *admin:set-password*) printf '%s' "$LIVEKEEPER_DATA_DIR" > "${seen}" ;; esac`,
		);
		const result = run('scripts/setup/setup.sh');
		expect(result.status).toBe(0);
		const expected = path.join(realpathSync(root), 'relative-data');
		expect(readFileSync(seen, 'utf8')).toBe(expected);
		expect(plistValue(readFileSync(plistFile(), 'utf8'), 'LIVEKEEPER_DATA_DIR')).toBe(
			`<string>${expected}</string>`,
		);
	});

	it('DB があれば、管理者パスワードの設定し直しを確かめる（既定はしない）', () => {
		mkdirSync(path.join(dataDir(), 'database'), { recursive: true });
		writeFileSync(path.join(dataDir(), 'database', 'app.sqlite'), '');
		const result = run('scripts/setup/setup.sh', [], 'n\n');
		expect(result.status).toBe(0);
		expect(result.stdout).toContain('管理者パスワードを設定し直しますか');
		expect(calls()).not.toContain('pnpm --filter server --silent admin:set-password');
	});
});

describe('削除許可の印', () => {
	it('既存の中身のあるディレクトリには印を置かない', () => {
		mkdirSync(logDir(), { recursive: true });
		writeFileSync(path.join(logDir(), 'other-app.log'), 'other');
		mkdirSync(agentsDir(), { recursive: true });
		const result = run('scripts/install/install-launchagent.sh');
		expect(result.status).toBe(0);
		expect(existsSync(path.join(logDir(), MARKER))).toBe(false);
		expect(result.stderr).toContain('既存のディレクトリのため');
	});
});

describe('scripts/uninstall/uninstall.sh（アンインストール）', () => {
	beforeEach(() => {
		mkdirSync(agentsDir(), { recursive: true });
		writeFileSync(plistFile(), '<plist/>');
		for (const dir of [path.join(dataDir(), 'database'), logDir(), recordingsDir()]) {
			mkdirSync(dir, { recursive: true });
		}
		writeFileSync(path.join(dataDir(), 'database', 'app.sqlite'), 'db');
		writeFileSync(path.join(recordingsDir(), 'video.mp4'), 'video');
		// セットアップが置く印
		writeFileSync(path.join(dataDir(), MARKER), '');
		writeFileSync(path.join(logDir(), MARKER), '');
		env.FAKE_LAUNCHCTL_PRINT_STATUS = '0';
	});

	it('印も無く既定の場所でもないディレクトリは、削除を選んでも削除しない', () => {
		rmSync(path.join(logDir(), MARKER));
		writeFileSync(path.join(logDir(), 'other-app.log'), 'other');
		const result = run('scripts/uninstall/uninstall.sh', ['--yes', '--delete-data']);
		expect(result.status).toBe(0);
		expect(result.stderr).toContain('削除しません');
		expect(existsSync(path.join(logDir(), 'other-app.log'))).toBe(true);
		expect(existsSync(dataDir())).toBe(false);
	});

	it('録画ファイル・部分ファイルを含む場所は削除しない', () => {
		writeFileSync(path.join(dataDir(), 'stray.mp4.part'), 'partial');
		const result = run('scripts/uninstall/uninstall.sh', ['--yes', '--delete-data']);
		expect(result.status).toBe(0);
		expect(existsSync(path.join(dataDir(), 'stray.mp4.part'))).toBe(true);
		expect(existsSync(logDir())).toBe(false);
	});

	it('保存先の指定がインストール時の plist と違えば、何も削除しない', () => {
		const installedRecordings = path.join(dataDir(), 'videos & more');
		mkdirSync(installedRecordings);
		writeFileSync(
			plistFile(),
			`<plist><dict><key>EnvironmentVariables</key>\n\t<dict>\n\t\t<key>LIVEKEEPER_DATA_DIR</key>\n\t\t<string>${dataDir()}</string>\n\t\t<key>LIVEKEEPER_LOG_DIR</key>\n\t\t<string>${logDir()}</string>\n\t\t<key>LIVEKEEPER_RECORDINGS_DIR</key>\n\t\t<string>${installedRecordings.replace('&', '&amp;')}</string>\n\t</dict></dict></plist>`,
		);
		const result = run('scripts/uninstall/uninstall.sh', ['--yes', '--delete-data']);
		expect(result.status).toBe(0);
		expect(result.stderr).toContain('LIVEKEEPER_RECORDINGS_DIR がインストール時');
		expect(result.stderr).not.toContain('LIVEKEEPER_DATA_DIR がインストール時');
		expect(existsSync(path.join(dataDir(), 'database', 'app.sqlite'))).toBe(true);
		expect(existsSync(logDir())).toBe(true);
		expect(existsSync(plistFile())).toBe(false);
	});

	it('改行を含む保存先の指定は受け付けない', () => {
		env.LIVEKEEPER_DATA_DIR = `${dataDir()}\n`;
		const result = run('scripts/uninstall/uninstall.sh', ['--yes', '--delete-data']);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('制御文字');
		expect(existsSync(dataDir())).toBe(true);
	});

	it('LaunchAgent を停止・削除し、設定・DB は既定で残す。録画動画は残す', () => {
		const result = run('scripts/uninstall/uninstall.sh', [], 'y\n\n');
		expect(result.status).toBe(0);
		expect(calls().filter((line) => line.startsWith('launchctl'))).toEqual([
			`launchctl print gui/${UID}/${LABEL}`,
			`launchctl bootout gui/${UID}/${LABEL}`,
		]);
		expect(existsSync(plistFile())).toBe(false);
		expect(existsSync(path.join(dataDir(), 'database', 'app.sqlite'))).toBe(true);
		expect(existsSync(logDir())).toBe(true);
		expect(existsSync(path.join(recordingsDir(), 'video.mp4'))).toBe(true);
		// Tailscale Serve・Keychain は案内だけ
		expect(result.stdout).toContain('tailscale serve status');
		expect(result.stdout).toContain(`security delete-generic-password -s ${LABEL}`);
		expect(calls().some((line) => line.startsWith('tailscale'))).toBe(false);
	});

	it('削除を選べば設定・DB・ログを削除する。録画動画は残す', () => {
		const result = run('scripts/uninstall/uninstall.sh', [], 'y\ny\n');
		expect(result.status).toBe(0);
		expect(existsSync(dataDir())).toBe(false);
		expect(existsSync(logDir())).toBe(false);
		expect(existsSync(path.join(recordingsDir(), 'video.mp4'))).toBe(true);
	});

	it('最初の確認で止めれば、何も変更しない', () => {
		const result = run('scripts/uninstall/uninstall.sh', [], 'n\n');
		expect(result.status).toBe(1);
		expect(calls()).toEqual([]);
		expect(existsSync(plistFile())).toBe(true);
	});

	it('--yes では確認を省き、設定・DB は残す', () => {
		const result = run('scripts/uninstall/uninstall.sh', ['--yes']);
		expect(result.status).toBe(0);
		expect(existsSync(plistFile())).toBe(false);
		expect(existsSync(path.join(dataDir(), 'database', 'app.sqlite'))).toBe(true);
	});

	it('録画データの保存先を含む場所は、削除を選んでも削除しない', () => {
		env.LIVEKEEPER_RECORDINGS_DIR = path.join(dataDir(), 'videos');
		mkdirSync(path.join(dataDir(), 'videos'));
		writeFileSync(path.join(dataDir(), 'videos', 'video.mp4'), 'video');
		const result = run('scripts/uninstall/uninstall.sh', ['--yes', '--delete-data']);
		expect(result.status).toBe(0);
		expect(result.stderr).toContain('削除しません');
		expect(existsSync(path.join(dataDir(), 'videos', 'video.mp4'))).toBe(true);
		expect(existsSync(path.join(dataDir(), 'database', 'app.sqlite'))).toBe(true);
		// 重ならないログは削除する
		expect(existsSync(logDir())).toBe(false);
	});

	it('録画データの保存先の中（partial/ など）は削除しない', () => {
		const partial = path.join(recordingsDir(), 'partial');
		mkdirSync(partial);
		writeFileSync(path.join(partial, 'part.mp4.part'), 'partial');
		env.LIVEKEEPER_LOG_DIR = partial;
		const result = run('scripts/uninstall/uninstall.sh', ['--yes', '--delete-data']);
		expect(result.status).toBe(0);
		expect(result.stderr).toContain('削除しません');
		expect(existsSync(path.join(partial, 'part.mp4.part'))).toBe(true);
		expect(existsSync(dataDir())).toBe(false);
	});

	it.each([
		['ホームそのもの（末尾が /.）', () => `${env.HOME}/.`],
		['ホームを含む場所（..）', () => `${env.HOME}/..`],
		['リポジトリ', () => REPO_DIR],
	])('%s は削除しない', (_label, dataPath) => {
		writeFileSync(path.join(env.HOME as string, 'keep.txt'), 'keep');
		env.LIVEKEEPER_DATA_DIR = dataPath();
		const result = run('scripts/uninstall/uninstall.sh', ['--yes', '--delete-data']);
		expect(result.status).toBe(0);
		expect(result.stderr).toContain('削除しません');
		expect(existsSync(path.join(env.HOME as string, 'keep.txt'))).toBe(true);
		expect(existsSync(path.join(REPO_DIR, 'package.json'))).toBe(true);
	});

	it('サーバーが動いていれば、設定・DB・ログを削除しない', () => {
		env.FAKE_LAUNCHCTL_PRINT_STATUS = '113';
		mkdirSync(path.join(dataDir(), 'runtime'), { recursive: true });
		writeFileSync(path.join(dataDir(), 'runtime', `server-${process.pid}.json`), '{}');
		const result = run('scripts/uninstall/uninstall.sh', ['--yes', '--delete-data']);
		expect(result.status).toBe(0);
		expect(result.stderr).toContain('サーバーが動いているため');
		expect(existsSync(path.join(dataDir(), 'database', 'app.sqlite'))).toBe(true);
	});

	it('登録されていなければ launchctl bootout を呼ばない', () => {
		env.FAKE_LAUNCHCTL_PRINT_STATUS = '113';
		const result = run('scripts/uninstall/uninstall.sh', ['--yes']);
		expect(result.status).toBe(0);
		expect(calls().filter((line) => line.startsWith('launchctl'))).toEqual([
			`launchctl print gui/${UID}/${LABEL}`,
		]);
		expect(existsSync(plistFile())).toBe(false);
	});
});

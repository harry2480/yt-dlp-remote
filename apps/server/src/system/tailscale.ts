import { existsSync } from 'node:fs';
import type { TailscaleStatusResponse } from '@app/shared';
import { type CommandResult, runCommand } from './run-command';

/**
 * Tailscale の状態確認（要件定義 §11.5・§15.1・§22.3）。
 * - `tailscale serve` などの設定は変更しない。Serve の設定コマンドは案内として返すだけ
 * - CLI の出力には IP アドレスや認証 URL も含まれるため、そのまま返さず必要な項目だけを取り出す
 * - CLI が無い・失敗した・出力を読めないときは「不明」とし、例外を投げない（サーバーを止めない）
 * - macOS 版の CLI の出力形式は、公開されている CLI の JSON に合わせたもので、実機では確かめていない【未検証】（#58）
 */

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

const COMMAND_TIMEOUT_MS = 3_000;

type RunTailscale = (
	file: string,
	args: string[],
	env: Record<string, string>,
) => Promise<CommandResult>;

/** Serve を設定するコマンド（要件定義 §22.3）。サーバーからは実行しない */
function serveCommand(port: number): string {
	return `tailscale serve --bg ${port}`;
}

function parseJson(output: string): unknown {
	try {
		return JSON.parse(output);
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `tailscale status --json` から接続状態の名前（例: Running）だけを取り出す */
export function parseBackendState(output: string): string | null {
	const parsed = parseJson(output);
	const value = isRecord(parsed) ? parsed.BackendState : undefined;
	return typeof value === 'string' && /^[A-Za-z]{1,32}$/.test(value) ? value : null;
}

/** `tailscale status --json` から、この Mac の Tailnet 上の名前だけを取り出す（末尾の . は除く） */
export function parseDnsName(output: string): string | null {
	const parsed = parseJson(output);
	const self = isRecord(parsed) ? parsed.Self : undefined;
	const value = isRecord(self) ? self.DNSName : undefined;
	if (typeof value !== 'string') return null;
	const name = value.replace(/\.$/, '').toLowerCase();
	return name.length <= 253 && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name) ? name : null;
}

/**
 * `tailscale serve status --json` に、このサーバーのポートへ転送する設定があるか。
 * `--bg` を付けずに動かしている設定（`Foreground` の中）も調べる
 */
export function serveTargetsPort(output: string, port: number): boolean {
	const parsed = parseJson(output);
	return isRecord(parsed) && configTargetsPort(parsed, port, 0);
}

function configTargetsPort(config: Record<string, unknown>, port: number, depth: number): boolean {
	const targets = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
	const web = isRecord(config.Web) ? config.Web : {};
	for (const site of Object.values(web)) {
		const handlers = isRecord(site) && isRecord(site.Handlers) ? site.Handlers : {};
		for (const handler of Object.values(handlers)) {
			const proxy = isRecord(handler) ? handler.Proxy : undefined;
			if (typeof proxy !== 'string') continue;
			// 例: "http://127.0.0.1:3000"・"127.0.0.1:3000"・"3000"
			const target = proxy.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
			if (targets.has(target) || target === String(port)) return true;
		}
	}
	// Foreground の中は 1 段だけを想定する
	if (depth > 0 || !isRecord(config.Foreground)) return false;
	return Object.values(config.Foreground).some(
		(session) => isRecord(session) && configTargetsPort(session, port, depth + 1),
	);
}

/**
 * `tailscale serve status --json` の設定で Funnel が有効か。
 * Serve の設定の `AllowFunnel`（例: {"mac.ts.net:443": true}）に true があれば有効とみなす。
 * `--bg` を付けずに動かしている設定は `Foreground`（セッションごとの設定）の中にあるため、そこも調べる。
 * 読めなければ null
 */
export function funnelEnabled(output: string): boolean | null {
	const parsed = parseJson(output);
	return isRecord(parsed) ? configFunnel(parsed, 0) : null;
}

function configFunnel(config: Record<string, unknown>, depth: number): boolean | null {
	const allow = config.AllowFunnel;
	if (allow !== undefined && allow !== null && !isRecord(allow)) return null;
	if (allow && Object.values(allow).some((value) => value === true)) return true;
	const foreground = config.Foreground;
	if (foreground === undefined || foreground === null) return false;
	// Foreground の中は 1 段だけを想定する。想定外の形は読めないものとして扱う
	if (!isRecord(foreground) || depth > 0) return null;
	let unreadable = false;
	for (const session of Object.values(foreground)) {
		const result = isRecord(session) ? configFunnel(session, depth + 1) : null;
		if (result === true) return true;
		if (result === null) unreadable = true;
	}
	return unreadable ? null : false;
}

type TailscaleStatus = Omit<TailscaleStatusResponse, 'checkedAt'>;

/** CLI を呼んで状態を調べる。失敗しても「不明」を返し、例外を投げない */
export async function inspectTailscale(deps: {
	port: number;
	exists: (file: string) => boolean;
	run: RunTailscale;
}): Promise<TailscaleStatus> {
	const base: TailscaleStatus = {
		state: 'unknown',
		backendState: null,
		cliFound: false,
		serve: 'unknown',
		funnel: 'unknown',
		dnsName: null,
		serveCommand: serveCommand(deps.port),
	};
	const binary = TAILSCALE_PATHS.find((file) => deps.exists(file));
	if (!binary) return base;
	const found = { ...base, cliFound: true };
	// CLI が見つかった後の実行の失敗（例外を含む）は「不明」とし、CLI が無いとは表示しない
	const run = async (args: string[]): Promise<CommandResult> => {
		try {
			return await deps.run(binary, args, TAILSCALE_CLI_ENV);
		} catch {
			return { ok: false, stdout: '' };
		}
	};
	const status = await run(['status', '--json']);
	// ログインしていないときなど、終了コードが 0 以外でも状態を出力することがあるため、出力で判断する
	const backendState = parseBackendState(status.stdout);
	if (!backendState) return found;
	if (backendState !== 'Running') {
		return { ...found, state: 'disconnected', backendState };
	}
	const connected: TailscaleStatus = {
		...found,
		state: 'connected',
		backendState,
		dnsName: parseDnsName(status.stdout),
	};
	const serve = await run(['serve', 'status', '--json']);
	if (!serve.ok) return connected;
	// 設定が 1 つも無いときは、空の出力か {} になる
	const output = serve.stdout.trim() === '' ? '{}' : serve.stdout;
	const funnel = funnelEnabled(output);
	if (funnel === null) return connected;
	return {
		...connected,
		serve: serveTargetsPort(output, deps.port) ? 'configured' : 'not_configured',
		funnel: funnel ? 'on' : 'off',
	};
}

/** 実際の環境で CLI を呼ぶ */
const defaultRunTailscale: RunTailscale = (file, args, env) =>
	runCommand(file, args, { env, timeoutMs: COMMAND_TIMEOUT_MS });

/**
 * Tailscale の状態を調べる。結果は cacheMs の間使い回す（画面を開くたびにプロセスを起動しない）。
 * 確認が終わっていない間は重ねて起動しない。初回だけは結果を待つ
 */
export function createTailscaleChecker(options: {
	port: number;
	run?: RunTailscale;
	exists?: (file: string) => boolean;
	cacheMs?: number;
	now?: () => number;
}) {
	const run = options.run ?? defaultRunTailscale;
	const exists = options.exists ?? existsSync;
	const cacheMs = options.cacheMs ?? 30_000;
	const now = options.now ?? Date.now;
	let cached: { at: number; value: Promise<TailscaleStatusResponse> } | undefined;

	async function inspect(at: number): Promise<TailscaleStatusResponse> {
		let status: TailscaleStatus;
		try {
			status = await inspectTailscale({ port: options.port, exists, run });
		} catch {
			status = {
				state: 'unknown',
				backendState: null,
				cliFound: false,
				serve: 'unknown',
				funnel: 'unknown',
				dnsName: null,
				serveCommand: serveCommand(options.port),
			};
		}
		return { ...status, checkedAt: new Date(at).toISOString() };
	}

	let latest: TailscaleStatusResponse | undefined;

	return {
		/**
		 * 期限が切れていれば確かめ直す。前回の結果があれば、確かめ直している間はそれを返す
		 * （応答しない CLI を待って GET /system を遅らせない）
		 */
		check(): Promise<TailscaleStatusResponse> {
			const at = now();
			if (!cached || at - cached.at >= cacheMs) {
				const value = inspect(at);
				void value.then((result) => {
					latest = result;
				});
				cached = { at, value };
				if (latest) return Promise.resolve(latest);
			}
			return latest ? Promise.resolve(latest) : cached.value;
		},
	};
}

export type TailscaleChecker = ReturnType<typeof createTailscaleChecker>;

/**
 * Web サーバーの起動後に記録する、Tailscale Serve の案内（§22.3）。
 * 状態とコマンドだけを含め、Tailnet 上の名前や IP アドレスは含めない（ログに残すため）
 */
export function startupGuidance(
	status: Pick<TailscaleStatusResponse, 'state' | 'cliFound' | 'serve' | 'funnel' | 'serveCommand'>,
): { level: 'info' | 'warn'; errorCode?: string; message: string } {
	if (status.funnel === 'on') {
		return {
			level: 'warn',
			errorCode: 'TAILSCALE_FUNNEL_ENABLED',
			message:
				'Tailscale Funnel が有効です。インターネットに公開されるため、tailscale funnel status で確かめて無効にしてください',
		};
	}
	if (status.serve === 'configured') {
		return { level: 'info', message: 'Tailscale Serve でこのサーバーを公開しています' };
	}
	const how = `iPhone から使うには、Mac の端末で「${status.serveCommand}」を実行してください（自動では実行しません。docs/setup.md §3）`;
	if (status.state === 'connected') {
		return { level: 'info', message: `Tailscale Serve の設定が見つかりません。${how}` };
	}
	const reason = status.cliFound
		? 'Tailscale に接続していないか、状態を確認できません'
		: 'Tailscale の CLI が見つかりません';
	return { level: 'info', message: `${reason}。Tailscale にログインしたうえで、${how}` };
}

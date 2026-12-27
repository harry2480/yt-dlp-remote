/**
 * Service Worker のキャッシュの方針（要件定義 §13.1）。
 * キャッシュするのは静的アセット（ビルド結果の assets/ とアイコンなど）だけにする。
 * 認証情報・機密情報・録画動画・API の応答（変更系も参照系も）、画面の HTML はキャッシュしない。
 * Service Worker の外でもテストできるよう、ブラウザの API に頼らない関数にする。
 */

const CACHE_PREFIX = 'livekeeper-static-';
/**
 * 版はビルドごとに変わる（vite.config.ts の __BUILD_ID__）。デプロイのたびに sw.js の中身が変わって
 * 更新が入り、インストールで取り直し、有効化のときに古い版のキャッシュ（古い assets/ を含む）を消す
 */
export const CACHE_NAME = `${CACHE_PREFIX}${__BUILD_ID__}`;

/** 有効化のときに消すキャッシュ（この アプリの古い版だけ） */
export function staleCacheNames(keys: readonly string[], current = CACHE_NAME): string[] {
	return keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== current);
}

/** 接続できないときに表示する画面 */
export const OFFLINE_URL = '/offline.html';

/** インストールのときに取っておくもの（どれも認証の要らない静的ファイル） */
export const PRECACHE_URLS = [
	OFFLINE_URL,
	'/offline.css',
	'/manifest.webmanifest',
	'/icons/icon-192.png',
	'/icons/icon-512.png',
	'/icons/apple-touch-icon.png',
] as const;

const PRECACHE_SET = new Set<string>(PRECACHE_URLS);

/** Vite がファイル名にハッシュを付けるディレクトリ。内容が変われば名前が変わる */
const HASHED_ASSETS = '/assets/';
const API_PREFIX = '/api/';

type RequestLike = {
	method: string;
	url: string;
	/** Range の付いた要求（動画のシークなど）は部分的な応答になるため扱わない */
	hasRange?: boolean;
};

/** キャッシュから返してよい要求か。同一オリジンの GET で、静的アセットのものだけ */
export function isCacheableRequest(request: RequestLike, origin: string): boolean {
	if (request.method !== 'GET' || request.hasRange) return false;
	let url: URL;
	try {
		url = new URL(request.url);
	} catch {
		return false;
	}
	if (url.origin !== origin) return false;
	// 問い合わせの付いた URL は、同じパスでも中身が違いうる
	if (url.search !== '') return false;
	if (url.pathname.startsWith(API_PREFIX)) return false;
	return url.pathname.startsWith(HASHED_ASSETS) || PRECACHE_SET.has(url.pathname);
}

type ResponseLike = {
	status: number;
	/** 'basic' は同一オリジンの応答 */
	type: string;
	headers: { get(name: string): string | null };
};

/** キャッシュに入れてよい応答か。完全な（206 でない）同一オリジンの応答で、保存を禁じていないもの */
export function isCacheableResponse(response: ResponseLike): boolean {
	if (response.status !== 200 || response.type !== 'basic') return false;
	const cacheControl = response.headers.get('Cache-Control')?.toLowerCase() ?? '';
	if (/\b(no-store|private)\b/.test(cacheControl)) return false;
	return response.headers.get('Set-Cookie') === null;
}

/** Tailscale Serve がサーバーにつながらないときなどに返す状態。Mac に接続できないものとして扱う */
const UNREACHABLE_STATUSES = new Set([502, 503, 504]);

type FetchDeps = {
	fetch: (request: Request) => Promise<Response>;
	match: (key: Request | string) => Promise<Response | undefined>;
	put: (request: Request, response: Response) => Promise<void>;
	origin: string;
};

/**
 * fetch イベントの扱い。null なら Service Worker は関与せず、ブラウザにそのまま任せる。
 * - API（動画・ダウンロードへの移動を含む）：関与しない（大きな応答や Range を Service Worker に通さない）
 * - 画面の移動（navigate）：常にネットワークから取り、つながらない・サーバーが応答しないときはオフライン画面を返す
 * - ハッシュ付きの静的アセット（assets/）：キャッシュにあればそれを返し、無ければ取ってキャッシュに入れる
 * - それ以外の静的ファイル（アイコンなど）：ネットワークを先に見て、つながらなければキャッシュから返す
 * - それ以外（SSE・外部の画像など）：関与しない
 * キャッシュへの保存は待たず、失敗しても応答には影響させない（容量の超過など）
 */
export function handleFetch(
	request: Request & { mode?: string },
	deps: FetchDeps,
): Promise<Response> | null {
	let url: URL;
	try {
		url = new URL(request.url);
	} catch {
		return null;
	}
	if (url.origin !== deps.origin || url.pathname.startsWith(API_PREFIX)) return null;
	if (request.mode === 'navigate' && request.method === 'GET') {
		const offline = async () => (await deps.match(OFFLINE_URL)) ?? Response.error();
		return deps
			.fetch(request)
			.then(
				(response) => (UNREACHABLE_STATUSES.has(response.status) ? offline() : response),
				offline,
			);
	}
	const cacheable = isCacheableRequest(
		{ method: request.method, url: request.url, hasRange: request.headers.has('Range') },
		deps.origin,
	);
	if (!cacheable) return null;
	const store = (response: Response) => {
		if (isCacheableResponse(response)) {
			deps.put(request, response.clone()).catch(() => undefined);
		}
		return response;
	};
	if (url.pathname.startsWith(HASHED_ASSETS)) {
		return (async () => (await deps.match(request)) ?? store(await deps.fetch(request)))();
	}
	return deps.fetch(request).then(store, async (error: unknown) => {
		const cached = await deps.match(request);
		if (cached) return cached;
		throw error;
	});
}

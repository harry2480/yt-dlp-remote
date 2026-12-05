/**
 * Service Worker のキャッシュの方針（要件定義 §13.1）。
 * キャッシュするのは静的アセット（ビルド結果の assets/ とアイコンなど）だけにする。
 * 認証情報・機密情報・録画動画・API の応答（変更系も参照系も）、画面の HTML はキャッシュしない。
 * Service Worker の外でもテストできるよう、ブラウザの API に頼らない関数にする。
 */

/** 中身を変えたら版を上げる。古い版のキャッシュは有効化のときに消す */
export const CACHE_PREFIX = 'ytlr-static-';
export const CACHE_NAME = `${CACHE_PREFIX}v1`;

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

type FetchDeps = {
	fetch: (request: Request) => Promise<Response>;
	match: (key: Request | string) => Promise<Response | undefined>;
	put: (request: Request, response: Response) => Promise<void>;
	origin: string;
};

/**
 * fetch イベントの扱い。null なら Service Worker は関与せず、ブラウザにそのまま任せる。
 * - 画面の移動（navigate）：常にネットワークから取り、つながらなければオフライン画面を返す
 * - 静的アセット：キャッシュにあればそれを返し、無ければ取ってキャッシュに入れる
 * - それ以外（API・動画・SSE・外部の画像など）：関与しない
 */
export function handleFetch(
	request: Request & { mode?: string },
	deps: FetchDeps,
): Promise<Response> | null {
	if (request.mode === 'navigate' && request.method === 'GET') {
		return deps.fetch(request).catch(async () => {
			const offline = await deps.match(OFFLINE_URL);
			return offline ?? Response.error();
		});
	}
	const cacheable = isCacheableRequest(
		{ method: request.method, url: request.url, hasRange: request.headers.has('Range') },
		deps.origin,
	);
	if (!cacheable) return null;
	return (async () => {
		const cached = await deps.match(request);
		if (cached) return cached;
		const response = await deps.fetch(request);
		if (isCacheableResponse(response)) await deps.put(request, response.clone());
		return response;
	})();
}

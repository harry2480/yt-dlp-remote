import { CACHE_NAME, CACHE_PREFIX, handleFetch, PRECACHE_URLS } from './cache-policy';

/**
 * Service Worker（要件定義 §13.1）。ビルドで /sw.js として出力する（vite.config.ts）。
 * キャッシュの方針は cache-policy.ts にまとめ、ここではブラウザのイベントにつなぐだけにする。
 * 画面（DOM）と型が混ざらないよう、使う API の型だけをここで宣言する
 */

type ExtendableEvent = Event & { waitUntil(promise: Promise<unknown>): void };
type FetchEvent = ExtendableEvent & {
	request: Request & { mode?: string };
	respondWith(response: Promise<Response>): void;
};
type WorkerScope = {
	location: Location;
	skipWaiting(): Promise<void>;
	clients: { claim(): Promise<void> };
	addEventListener(type: 'install' | 'activate', listener: (event: ExtendableEvent) => void): void;
	addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void;
};

const worker = self as unknown as WorkerScope;

worker.addEventListener('install', (event) => {
	event.waitUntil(
		caches
			.open(CACHE_NAME)
			.then((cache) => cache.addAll([...PRECACHE_URLS]))
			.then(() => worker.skipWaiting()),
	);
});

worker.addEventListener('activate', (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) =>
				Promise.all(
					keys
						.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
						.map((key) => caches.delete(key)),
				),
			)
			.then(() => worker.clients.claim()),
	);
});

worker.addEventListener('fetch', (event) => {
	const response = handleFetch(event.request, {
		fetch: (request) => fetch(request),
		match: (key) => caches.match(key),
		put: (request, response) =>
			caches.open(CACHE_NAME).then((cache) => cache.put(request, response)),
		origin: worker.location.origin,
	});
	if (response) event.respondWith(response);
});

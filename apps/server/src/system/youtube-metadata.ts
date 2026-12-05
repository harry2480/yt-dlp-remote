import type { VideoMetadata } from '@app/shared';
import { buildCanonicalWatchUrl, isValidVideoId } from '../recording/youtube-url';

/**
 * YouTube の動画メタデータの取得（要件定義 §12.4、§15.6）。
 * 利用者の URL は使わず、検証済みの動画 ID から組み立てた正規の URL だけを、
 * 固定の oEmbed エンドポイントに問い合わせる。リダイレクトは追わない。
 */

const OEMBED_ENDPOINT = 'https://www.youtube.com/oembed';
const TIMEOUT_MS = 5_000;
/** 応答の最大サイズ。oEmbed の応答は数 KB に収まる */
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 300;
/** 取得できた結果を使い回す時間と件数（§20.2「メタデータ取得結果を適切にキャッシュ」） */
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_ENTRIES = 200;

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function text(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed === '' ? null : trimmed.slice(0, MAX_TEXT_LENGTH);
}

/** 本文を上限まで読む。上限を超えたら受信を打ち切って null を返す */
async function readLimited(res: Response): Promise<string | null> {
	const declared = Number(res.headers.get('content-length'));
	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		await res.body?.cancel();
		return null;
	}
	if (!res.body) return '';
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_RESPONSE_BYTES) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

export function createMetadataResolver(
	options: { fetch?: FetchLike; now?: () => number; timeoutMs?: number } = {},
) {
	const fetchImpl = options.fetch ?? fetch;
	const now = options.now ?? Date.now;
	const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
	const cache = new Map<string, { at: number; value: VideoMetadata }>();

	async function request(videoId: string): Promise<VideoMetadata | null> {
		const query = new URLSearchParams({ format: 'json', url: buildCanonicalWatchUrl(videoId) });
		const res = await fetchImpl(`${OEMBED_ENDPOINT}?${query}`, {
			redirect: 'error',
			signal: AbortSignal.timeout(timeoutMs),
			headers: { Accept: 'application/json' },
		});
		if (!res.ok) return null;
		const raw = await readLimited(res);
		if (raw === null) return null;
		const body = JSON.parse(raw) as Record<string, unknown>;
		const title = text(body.title);
		if (!title) return null;
		return {
			title,
			channelName: text(body.author_name),
			// サムネイルは応答の URL を使わず、動画 ID から組み立てる（任意の URL を画面に出さない）
			thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
		};
	}

	return {
		/** 動画 ID のメタデータを返す。取得できなければ null（例外は投げない） */
		async resolve(videoId: string): Promise<VideoMetadata | null> {
			if (!isValidVideoId(videoId)) return null;
			const cached = cache.get(videoId);
			if (cached && now() - cached.at < CACHE_TTL_MS) return cached.value;
			let value: VideoMetadata | null;
			try {
				value = await request(videoId);
			} catch {
				value = null;
			}
			// 失敗は使い回さない（一時的な失敗のあとに取り直せるように）
			if (value) {
				cache.delete(videoId);
				cache.set(videoId, { at: now(), value });
				if (cache.size > CACHE_MAX_ENTRIES) {
					const oldest = cache.keys().next().value;
					if (oldest !== undefined) cache.delete(oldest);
				}
			}
			return value;
		},
	};
}

export type MetadataResolver = ReturnType<typeof createMetadataResolver>;

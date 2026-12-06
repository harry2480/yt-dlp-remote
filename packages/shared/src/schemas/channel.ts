import { z } from 'zod';
import { DEFAULT_RECORDING_QUALITY, RECORDING_QUALITIES } from '../constants/recording';

/**
 * 監視するチャンネル（要件定義 FR-014、§9.10、§15.6）。
 * 監視と自動録画は別の機能で行い、ここでは登録・管理だけを扱う。
 */

/** YouTube のチャンネル ID（UC で始まる 24 文字、§15.6） */
export const YOUTUBE_CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;

/** キーワード 1 件の最大文字数 */
const CHANNEL_KEYWORD_MAX_LENGTH = 100;
/** 含む・除外キーワードそれぞれの最大件数 */
const CHANNEL_KEYWORDS_MAX_COUNT = 50;
/** チャンネル名（表示名）の最大文字数 */
const CHANNEL_NAME_MAX_LENGTH = 100;

const youtubeChannelIdSchema = z
	.string()
	.trim()
	.regex(YOUTUBE_CHANNEL_ID_PATTERN, 'チャンネル ID は UC で始まる 24 文字で入力してください');

/** 検証したチャンネル ID から、チャンネルのページの URL を組み立てる（§15.6。利用者の入力した URL は使わない） */
export function channelPageUrl(youtubeChannelId: string): string {
	return `https://www.youtube.com/channel/${youtubeChannelId}`;
}

/**
 * 入力（チャンネル ID、または https://www.youtube.com/channel/<ID> の URL）からチャンネル ID を取り出す。
 * 文字列を調べるだけで、外部へは問い合わせない。@ハンドルなど ID を含まない形式は null
 */
export function extractYouTubeChannelId(input: string): string | null {
	const value = input.trim();
	if (YOUTUBE_CHANNEL_ID_PATTERN.test(value)) return value;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
	if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname.toLowerCase())) {
		return null;
	}
	const match = /^\/channel\/([^/]+)(?:\/.*)?$/.exec(url.pathname);
	const id = match?.[1];
	return id && YOUTUBE_CHANNEL_ID_PATTERN.test(id) ? id : null;
}

/**
 * キーワードの一覧。前後の空白を除き、空のものと重複を除く（大文字小文字・全角半角は照合時に正規化する、FR-014）
 */
const keywordsSchema = z
	.array(z.string().trim().max(CHANNEL_KEYWORD_MAX_LENGTH))
	.transform((values) => [...new Set(values.filter((v) => v !== ''))])
	// 件数は空白と重複を除いた後で数える
	.pipe(z.array(z.string()).max(CHANNEL_KEYWORDS_MAX_COUNT));

const channelNameSchema = z.string().trim().min(1).max(CHANNEL_NAME_MAX_LENGTH);

/** POST /api/v1/channels のリクエスト */
export const createChannelRequestSchema = z
	.object({
		youtubeChannelId: youtubeChannelIdSchema,
		name: channelNameSchema,
		enabled: z.boolean().default(true),
		quality: z.enum(RECORDING_QUALITIES).default(DEFAULT_RECORDING_QUALITY),
		includeKeywords: keywordsSchema.default([]),
		excludeKeywords: keywordsSchema.default([]),
	})
	.strict();

export type CreateChannelRequest = z.infer<typeof createChannelRequestSchema>;

/**
 * PATCH /api/v1/channels/:id のリクエスト。変更する項目だけを送る。
 * チャンネル ID は変えられない（別のチャンネルにするときは登録し直す）
 */
export const updateChannelRequestSchema = z
	.object({
		name: channelNameSchema,
		enabled: z.boolean(),
		quality: z.enum(RECORDING_QUALITIES),
		includeKeywords: keywordsSchema,
		excludeKeywords: keywordsSchema,
	})
	.partial()
	.strict()
	.refine((value) => Object.keys(value).length > 0, { message: '変更する項目がありません' });

export type UpdateChannelRequest = z.infer<typeof updateChannelRequestSchema>;

/** チャンネルの応答 */
export type ChannelResponse = {
	id: string;
	youtubeChannelId: string;
	name: string;
	/** チャンネル ID から組み立てたチャンネルのページ */
	url: string;
	enabled: boolean;
	quality: (typeof RECORDING_QUALITIES)[number];
	includeKeywords: string[];
	excludeKeywords: string[];
	/** 最後に確認した日時（UTC の ISO 8601）。未確認なら null */
	lastCheckedAt: string | null;
	lastError: string | null;
	consecutiveErrors: number;
	createdAt: string;
	updatedAt: string;
};

/** GET /api/v1/channels の応答 */
export type ChannelListResponse = { items: ChannelResponse[] };

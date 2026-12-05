import { z } from 'zod';

/** POST /api/v1/metadata/resolve のリクエスト（要件定義 §11.5、§12.4） */
export const resolveMetadataRequestSchema = z.object({
	url: z.string().trim().min(1).max(2048),
});

/** 動画のメタデータ。取得できなければ null（登録は妨げない、§12.4） */
export type VideoMetadata = {
	title: string;
	channelName: string | null;
	thumbnailUrl: string;
};

/** POST /api/v1/metadata/resolve の応答 */
export type ResolveMetadataResponse = {
	videoId: string;
	/** 動画 ID から組み立て直した正規の URL */
	url: string;
	metadata: VideoMetadata | null;
};

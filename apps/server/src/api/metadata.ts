import { type ResolveMetadataResponse, resolveMetadataRequestSchema } from '@app/shared';
import { Hono } from 'hono';
import type { RequestIdVariables } from '../middleware/request-id';
import { normalizeYouTubeUrl } from '../recording/youtube-url';
import type { MetadataResolver } from '../system/youtube-metadata';
import { errorResponse } from './errors';

/**
 * メタデータ API（POST /api/v1/metadata/resolve、要件定義 §11.5、§12.4、§15.6）。
 * URL を検証して動画 ID を取り出し、正規の URL とメタデータを返す。
 * メタデータを取得できなくても 200 で返し（metadata: null）、登録は妨げない。
 */
export function createMetadataRoutes(deps: { resolver?: MetadataResolver }) {
	const app = new Hono<{ Variables: RequestIdVariables }>();

	app.post('/resolve', async (c) => {
		const body = await c.req.json().catch(() => undefined);
		const parsed = resolveMetadataRequestSchema.safeParse(body);
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力が正しくありません',
				parsed.error.issues,
			);
		}
		const normalized = normalizeYouTubeUrl(parsed.data.url);
		if (!normalized.ok) {
			return errorResponse(c, 400, 'INVALID_YOUTUBE_URL', '対応していない YouTube URL です', {
				reason: normalized.error,
			});
		}
		const metadata = deps.resolver ? await deps.resolver.resolve(normalized.videoId) : null;
		if (!metadata) {
			c.get('logger')
				.child({ category: 'app' })
				.info({ videoId: normalized.videoId }, '動画のメタデータを取得できませんでした');
		}
		return c.json<ResolveMetadataResponse>({
			videoId: normalized.videoId,
			url: normalized.url,
			metadata,
		});
	});

	return app;
}

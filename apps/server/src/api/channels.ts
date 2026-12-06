import {
	type ChannelListResponse,
	createChannelRequestSchema,
	updateChannelRequestSchema,
} from '@app/shared';
import { type Context, Hono } from 'hono';
import type { AppDatabase } from '../database/client';
import type { RequestIdVariables } from '../middleware/request-id';
import {
	type ChannelError,
	createChannel,
	deleteChannel,
	getChannel,
	listChannels,
	toChannelResponse,
	updateChannel,
} from '../services/channel-service';
import { errorResponse } from './errors';

type ChannelRoutesDeps = {
	db: AppDatabase;
};

type AppContext = Context<{ Variables: RequestIdVariables }>;

function channelErrorResponse(c: AppContext, error: ChannelError) {
	switch (error.code) {
		case 'conflict':
			return errorResponse(c, 409, 'CHANNEL_CONFLICT', 'このチャンネルは既に登録されています', {
				channelId: error.channelId,
			});
		case 'not_found':
			return errorResponse(c, 404, 'CHANNEL_NOT_FOUND', 'チャンネルが見つかりません');
	}
}

async function readJson(c: AppContext): Promise<unknown> {
	const text = await c.req.text();
	if (text.trim() === '') return {};
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * チャンネル API（要件定義 FR-014、§9.10、§15.6）。セッションでのみ使える（API トークンのスコープは無い）。
 * SQLite への保存が完了してから応答する
 */
export function createChannelRoutes(deps: ChannelRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();

	function logger(c: AppContext, channelId: string) {
		return c.get('logger').child({ category: 'app', channelId });
	}

	app.get('/', (c) => {
		const items = listChannels({ db: deps.db }).map(toChannelResponse);
		return c.json<ChannelListResponse>({ items });
	});

	app.post('/', async (c) => {
		const parsed = createChannelRequestSchema.safeParse(await readJson(c));
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}
		const result = createChannel({ db: deps.db }, parsed.data);
		if (!result.ok) return channelErrorResponse(c, result.error);
		logger(c, result.channel.id).info('チャンネルを登録しました');
		return c.json(toChannelResponse(result.channel), 201);
	});

	app.get('/:id', (c) => {
		const channel = getChannel({ db: deps.db }, c.req.param('id'));
		if (!channel) return channelErrorResponse(c, { code: 'not_found' });
		return c.json(toChannelResponse(channel));
	});

	app.patch('/:id', async (c) => {
		const parsed = updateChannelRequestSchema.safeParse(await readJson(c));
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}
		const result = updateChannel({ db: deps.db }, c.req.param('id'), parsed.data);
		if (!result.ok) return channelErrorResponse(c, result.error);
		logger(c, result.channel.id).info(
			{ fields: Object.keys(parsed.data) },
			'チャンネルの設定を変更しました',
		);
		return c.json(toChannelResponse(result.channel));
	});

	app.delete('/:id', (c) => {
		const result = deleteChannel({ db: deps.db }, c.req.param('id'));
		if (!result.ok) return channelErrorResponse(c, result.error);
		logger(c, result.channel.id).info('チャンネルを削除しました');
		return c.body(null, 204);
	});

	return app;
}

import { type CreateRecordingResponse, createRecordingRequestSchema } from '@app/shared';
import { Hono } from 'hono';
import type { AppDatabase } from '../database/client';
import type { RequestIdVariables } from '../middleware/request-id';
import { createImmediateRecording, requestRecordingStop } from '../services/recording-service';
import { errorResponse } from './errors';

type RecordingRoutesDeps = {
	db: AppDatabase;
	/** 録画要求を登録したことを録画ワーカーへ知らせる（ポーリングを待たずに着手させる） */
	onRecordingQueued?: () => void;
	/** 停止要求を録画ワーカーへ伝える（録画プロセスへシグナルを送る） */
	onRecordingStopRequested?: (id: string) => void;
};

/** 録画 API（§11.3）。録画の完了を待たずに 202 を返す（§7.3） */
export function createRecordingRoutes(deps: RecordingRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();

	app.post('/', async (c) => {
		const body = await c.req.json().catch(() => undefined);
		const parsed = createRecordingRequestSchema.safeParse(body);
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}

		const result = createImmediateRecording({ db: deps.db }, parsed.data);
		if (!result.ok) {
			if (result.error === 'invalid_url') {
				return errorResponse(c, 400, 'INVALID_YOUTUBE_URL', '対応していない YouTube URL です', {
					reason: result.detail,
				});
			}
			return errorResponse(
				c,
				409,
				'RECORDING_CONFLICT',
				'同じ動画の録画または予約が既に登録されています',
			);
		}

		c.get('logger')
			.child({ category: 'recording', recordingId: result.id })
			.info('即時録画を受け付けました');
		deps.onRecordingQueued?.();
		const response: CreateRecordingResponse = { id: result.id, status: result.status };
		return c.json(response, 202);
	});

	app.post('/:id/stop', (c) => {
		const id = c.req.param('id');
		const result = requestRecordingStop({ db: deps.db }, id);
		if (!result.ok) {
			if (result.error === 'not_found') {
				return errorResponse(c, 404, 'RECORDING_NOT_FOUND', '録画が見つかりません');
			}
			return errorResponse(
				c,
				409,
				'RECORDING_NOT_STOPPABLE',
				'この録画は既に終了しているため停止できません',
				{ status: result.status },
			);
		}
		c.get('logger')
			.child({ category: 'recording', recordingId: id })
			.info({ status: result.status }, '録画の停止要求を受け付けました');
		if (result.signalWorker) deps.onRecordingStopRequested?.(id);
		const response: CreateRecordingResponse = { id, status: result.status };
		return c.json(response, 202);
	});

	return app;
}

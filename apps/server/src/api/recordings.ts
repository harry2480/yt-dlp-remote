import {
	type CreateRecordingResponse,
	createRecordingRequestSchema,
	type ServerEvent,
} from '@app/shared';
import { Hono } from 'hono';
import type { AppDatabase } from '../database/client';
import { recordingStatusEvent } from '../events/recording-events';
import { storageWarningEvent } from '../events/storage-events';
import type { RequestIdVariables } from '../middleware/request-id';
import { normalizeYouTubeUrl } from '../recording/youtube-url';
import {
	createImmediateRecording,
	recordStorageShortage,
	requestRecordingStop,
} from '../services/recording-service';
import type { CapacityStatus } from '../storage/capacity';
import { errorResponse } from './errors';

type RecordingRoutesDeps = {
	db: AppDatabase;
	/** 録画要求を登録したことを録画ワーカーへ知らせる（ポーリングを待たずに着手させる） */
	onRecordingQueued?: () => void;
	/** 停止要求を録画ワーカーへ伝える（録画プロセスへシグナルを送る） */
	onRecordingStopRequested?: (id: string) => void;
	/** 状態の変化を SSE へ流す（§14） */
	publish?: (event: ServerEvent) => void;
	/** 録画を受け付ける前に保存先の空き容量を確かめる（§8.5）。省略すると確かめない */
	checkStorage?: () => CapacityStatus;
};

/** 録画 API（§11.3）。録画の完了を待たずに 202 を返す（§7.3） */
export function createRecordingRoutes(deps: RecordingRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();
	function publishStatus(id: string, status: CreateRecordingResponse['status']) {
		const event = recordingStatusEvent(id, status);
		if (event) deps.publish?.(event);
	}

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

		// 入力の誤りは容量に関係なく先に返す（容量不足の記録を誤った入力で増やさない）
		const normalized = normalizeYouTubeUrl(parsed.data.url);
		if (!normalized.ok) {
			return errorResponse(c, 400, 'INVALID_YOUTUBE_URL', '対応していない YouTube URL です', {
				reason: normalized.error,
			});
		}

		// 空き容量が不足していれば新規録画を受け付けない（§8.5、§11.8）
		let capacity: CapacityStatus | undefined;
		try {
			capacity = deps.checkStorage?.();
		} catch (error) {
			c.get('logger')
				.child({ category: 'storage' })
				.error(
					{ err: error, errorCode: 'STORAGE_CHECK_FAILED' },
					'保存先の空き容量を確かめられませんでした',
				);
			return errorResponse(
				c,
				503,
				'STORAGE_CHECK_FAILED',
				'保存先の空き容量を確かめられないため、録画を受け付けられません',
			);
		}
		if (capacity && !capacity.ok) {
			recordStorageShortage({ db: deps.db }, capacity);
			c.get('logger')
				.child({ category: 'storage' })
				.warn(
					{ freeBytes: capacity.freeBytes, requiredBytes: capacity.requiredBytes },
					'保存先の空き容量が不足しているため、録画を受け付けませんでした',
				);
			deps.publish?.(storageWarningEvent(capacity));
			return errorResponse(c, 507, 'STORAGE_FULL', '保存先の空き容量が不足しています', {
				freeBytes: capacity.freeBytes,
				requiredBytes: capacity.requiredBytes,
			});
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
		publishStatus(result.id, result.status);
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
				'この録画は現在停止できない状態です',
				{ status: result.status },
			);
		}
		c.get('logger')
			.child({ category: 'recording', recordingId: id })
			.info({ status: result.status }, '録画の停止要求を受け付けました');
		// 既に stopping だった場合（再送）は状態が変わっていないため通知しない
		if (result.changed) publishStatus(id, result.status);
		if (result.signalWorker) deps.onRecordingStopRequested?.(id);
		const response: CreateRecordingResponse = { id, status: result.status };
		return c.json(response, 202);
	});

	return app;
}

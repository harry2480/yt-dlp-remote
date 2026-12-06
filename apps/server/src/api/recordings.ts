import { closeSync, createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import {
	type CreateRecordingResponse,
	createRecordingRequestSchema,
	RECORDING_STATUSES,
	type ServerEvent,
	updateRecordingRequestSchema,
} from '@app/shared';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppDatabase } from '../database/client';
import { recordingStatusEvent } from '../events/recording-events';
import { storageWarningEvent } from '../events/storage-events';
import type { RequestIdVariables } from '../middleware/request-id';
import { normalizeYouTubeUrl } from '../recording/youtube-url';
import { openRecordingFile, parseRangeHeader } from '../services/recording-file-access';
import {
	checkRetryable,
	deleteRecordingFile,
	deleteRecordingHistory,
	getRecordingDetail,
	getRecordingLogs,
	listRecordings,
	retryRecording,
	setRecordingProtection,
} from '../services/recording-history';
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
	/** 録画データの保存先ルート。ファイルの削除はこの配下に限る（§15.7）。省略するとファイルを削除できない */
	storageRoot?: string;
};

type AppContext = Context<{ Variables: RequestIdVariables }>;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** GET /recordings の検索条件。status はカンマ区切りで複数指定できる */
const listQuerySchema = z.object({
	status: z
		.string()
		.transform((value) => value.split(',').filter((s) => s !== ''))
		.pipe(z.array(z.enum(RECORDING_STATUSES)).max(RECORDING_STATUSES.length))
		.optional(),
	videoId: z.string().regex(VIDEO_ID).optional(),
	scheduleId: z
		.string()
		.transform((value) => value.split(',').filter((s) => s !== ''))
		.pipe(z.array(z.string().max(100)).min(1).max(100))
		.optional(),
	title: z.string().trim().min(1).max(200).optional(),
	channel: z.string().trim().min(1).max(200).optional(),
	sort: z.enum(['createdAt', 'startedAt', 'finishedAt', 'size']).default('createdAt'),
	order: z.enum(['asc', 'desc']).default('desc'),
	limit: z.coerce.number().int().min(1).max(500).default(100),
	offset: z.coerce.number().int().min(0).default(0),
});

function notFound(c: AppContext) {
	return errorResponse(c, 404, 'RECORDING_NOT_FOUND', '録画が見つかりません');
}

/** 録画 API（§11.3）。録画の完了を待たずに 202 を返す（§7.3） */
export function createRecordingRoutes(deps: RecordingRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();
	function publishStatus(id: string, status: CreateRecordingResponse['status']) {
		const event = recordingStatusEvent(id, status);
		if (event) deps.publish?.(event);
	}

	/** 空き容量が不足していれば新規録画・再実行を受け付けない（§8.5、§11.8）。問題なければ undefined */
	function checkCapacity(c: AppContext) {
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
		return undefined;
	}

	app.get('/', (c) => {
		const query = listQuerySchema.safeParse(c.req.query());
		if (!query.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'検索条件が正しくありません',
				query.error.issues,
			);
		}
		return c.json(listRecordings({ db: deps.db }, query.data));
	});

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

		const storageError = checkCapacity(c);
		if (storageError) return storageError;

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

	app.get('/:id', (c) => {
		const detail = getRecordingDetail(
			{ db: deps.db, storageRoot: deps.storageRoot },
			c.req.param('id'),
		);
		if (!detail) return notFound(c);
		return c.json(detail);
	});

	/** 保護の付け外し（§8.5）。保護を付けた録画は自動削除の対象外にする */
	app.patch('/:id', async (c) => {
		const id = c.req.param('id');
		const body = await c.req.json().catch(() => undefined);
		const parsed = updateRecordingRequestSchema.safeParse(body);
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}
		const result = setRecordingProtection({ db: deps.db }, id, parsed.data.protected);
		if (!result.ok) return notFound(c);
		if (result.changed) {
			// 他の画面に一覧・詳細を取り直させる。既存のイベント（今の状態の recording.*）を送る。
			// §14.1 に種別の無い途中の状態（waiting・starting・processing）では送らない
			publishStatus(id, result.recording.status);
			c.get('logger')
				.child({ category: 'recording', recordingId: id })
				.info(
					{ protected: parsed.data.protected },
					parsed.data.protected ? '録画に保護を付けました' : '録画の保護を外しました',
				);
		}
		return c.json(result.recording);
	});

	app.get('/:id/logs', (c) => {
		const logs = getRecordingLogs({ db: deps.db }, c.req.param('id'));
		if (!logs) return notFound(c);
		return c.json(logs);
	});

	app.post('/:id/retry', (c) => {
		const id = c.req.param('id');
		// 再実行できない録画には、容量の確認より先にその理由を返す
		const refused = checkRetryable({ db: deps.db }, id);
		if (!refused) {
			const storageError = checkCapacity(c);
			if (storageError) return storageError;
		}
		const result = refused ?? retryRecording({ db: deps.db }, id);
		if (!result.ok) {
			switch (result.error) {
				case 'not_found':
					return notFound(c);
				case 'conflict':
					return errorResponse(
						c,
						409,
						'RECORDING_CONFLICT',
						'同じ動画の録画または予約が既に登録されています',
					);
				case 'orphan_unverified':
					return errorResponse(
						c,
						409,
						'RECORDING_NOT_RETRYABLE',
						'前回の録画プロセスが止まったことを確かめられていないため、再実行できません',
						{ reason: 'orphan_unverified' },
					);
				case 'end_passed':
					return errorResponse(
						c,
						409,
						'RECORDING_NOT_RETRYABLE',
						'終了時刻を過ぎた録画は再実行できません',
						{ reason: 'end_passed' },
					);
				case 'not_retryable':
					return errorResponse(
						c,
						409,
						'RECORDING_NOT_RETRYABLE',
						'失敗・中断した録画だけを再実行できます',
						{ status: result.status },
					);
			}
		}
		c.get('logger')
			.child({ category: 'recording', recordingId: id })
			.info('録画の再実行を受け付けました');
		publishStatus(id, result.status);
		deps.onRecordingQueued?.();
		const response: CreateRecordingResponse = { id, status: result.status };
		return c.json(response, 202);
	});

	app.delete('/:id', (c) => {
		const id = c.req.param('id');
		const result = deleteRecordingHistory({ db: deps.db }, id);
		if (!result.ok) {
			switch (result.error) {
				case 'not_found':
					return notFound(c);
				case 'active':
					return errorResponse(
						c,
						409,
						'RECORDING_ACTIVE',
						'終了していない録画の履歴は削除できません',
						{ status: result.status },
					);
				case 'has_files':
					return errorResponse(
						c,
						409,
						'RECORDING_HAS_FILES',
						'ファイルが残っている録画の履歴は削除できません。先にファイルを削除してください',
						{ fileIds: result.fileIds },
					);
			}
		}
		c.get('logger')
			.child({ category: 'recording', recordingId: id })
			.info('録画履歴を削除しました');
		return c.body(null, 204);
	});

	app.delete('/:id/files/:fileId', (c) => {
		const id = c.req.param('id');
		const fileId = c.req.param('fileId');
		if (!deps.storageRoot) {
			return errorResponse(
				c,
				503,
				'STORAGE_UNAVAILABLE',
				'保存先が設定されていないため、ファイルを削除できません',
			);
		}
		const result = deleteRecordingFile({ db: deps.db, storageRoot: deps.storageRoot }, id, fileId);
		if (!result.ok) {
			switch (result.error) {
				case 'not_found':
					return errorResponse(c, 404, 'FILE_NOT_FOUND', 'ファイルが見つかりません');
				case 'active':
					return errorResponse(
						c,
						409,
						'RECORDING_ACTIVE',
						'録画中・後処理中の録画のファイルは削除できません',
						{ status: result.status },
					);
				case 'not_deletable':
					return errorResponse(
						c,
						409,
						'FILE_NOT_DELETABLE',
						'このファイルは削除できる場所にありません',
					);
			}
		}
		if (!result.alreadyDeleted) {
			const fileLogger = c.get('logger').child({ category: 'recording', recordingId: id });
			if (result.missing) {
				fileLogger.warn({ fileId }, '削除するファイルが既にありませんでした');
			} else {
				fileLogger.info({ fileId }, '録画ファイルを削除しました');
			}
		}
		return c.json(result.file);
	});

	/**
	 * 録画のファイルを読み出す（再生・ダウンロード）。HTTP Range Request に対応し、シークできるようにする。
	 * ファイル ID を経由してだけ開く（§15.7）
	 */
	function serveFile(c: AppContext, purpose: 'play' | 'download') {
		const id = c.req.param('id') ?? '';
		const fileId = c.req.param('fileId') ?? '';
		if (!deps.storageRoot) {
			return errorResponse(c, 503, 'STORAGE_UNAVAILABLE', '保存先が設定されていません');
		}
		const result = openRecordingFile(
			{ db: deps.db, storageRoot: deps.storageRoot },
			id,
			fileId,
			purpose,
		);
		if (!result.ok) {
			switch (result.error) {
				case 'not_found':
					return errorResponse(c, 404, 'FILE_NOT_FOUND', 'ファイルが見つかりません');
				case 'missing':
					return errorResponse(
						c,
						404,
						'FILE_MISSING',
						'ファイルが見つかりません。Mac 上で移動・削除された可能性があります',
					);
				case 'active':
					return errorResponse(
						c,
						409,
						'RECORDING_ACTIVE',
						'録画中・後処理中の録画のファイルは開けません',
						{ status: result.status },
					);
				case 'not_accessible':
					return errorResponse(c, 403, 'FILE_NOT_ACCESSIBLE', 'このファイルは開けません');
				case 'unsupported':
					return errorResponse(
						c,
						415,
						'UNSUPPORTED_MEDIA',
						'ブラウザで再生できない形式です。ダウンロードするか、Mac 上で再生してください',
					);
			}
		}
		const file = result.file;
		// 開いたファイルは、ストリームに渡すまでの間に例外が起きても必ず閉じる
		try {
			// 再開のときの If-Range が今のファイルの更新日時と違えば、範囲を無視して全体を返す（RFC 9110 §13.1.5）
			const ifRange = c.req.header('If-Range');
			const rangeHeader =
				ifRange === undefined || ifRange === file.modifiedAt.toUTCString()
					? c.req.header('Range')
					: undefined;
			const range = parseRangeHeader(rangeHeader, file.size);
			const headers = new Headers({
				'Accept-Ranges': 'bytes',
				'Content-Type': file.contentType,
				'Content-Disposition': contentDisposition(
					purpose === 'play' ? 'inline' : 'attachment',
					file.fileName,
				),
				'Last-Modified': file.modifiedAt.toUTCString(),
				'Cache-Control': 'private, no-cache',
			});
			if (range.kind === 'unsatisfiable') {
				closeSync(file.fd);
				headers.set('Content-Range', `bytes */${file.size}`);
				return new Response(null, { status: 416, headers });
			}
			const { start, end } =
				range.kind === 'partial' ? range.range : { start: 0, end: file.size - 1 };
			const length = end - start + 1;
			headers.set('Content-Length', String(Math.max(0, length)));
			if (range.kind === 'partial') {
				headers.set('Content-Range', `bytes ${start}-${end}/${file.size}`);
			}
			const status = range.kind === 'partial' ? 206 : 200;
			// HEAD や空のファイルでは中身を読まないので、ここで閉じる
			if (c.req.method === 'HEAD' || length <= 0) {
				closeSync(file.fd);
				return new Response(null, { status, headers });
			}
			const stream = createReadStream('', { fd: file.fd, start, end, autoClose: true });
			return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
				status,
				headers,
			});
		} catch (error) {
			closeSync(file.fd);
			throw error;
		}
	}

	app.get('/:id/files/:fileId/video', (c) => serveFile(c, 'play'));
	app.get('/:id/files/:fileId/download', (c) => serveFile(c, 'download'));

	return app;
}

/** Content-Disposition。日本語などのファイル名は filename* で渡し、filename には ASCII の代替を入れる */
function contentDisposition(type: 'inline' | 'attachment', fileName: string): string {
	const fallback = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
	let encoded: string;
	try {
		encoded = encodeURIComponent(fileName).replace(
			/['()*]/g,
			(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
		);
	} catch {
		// 対になっていないサロゲートを含む名前は符号化できないため、ASCII の代替だけを使う
		encoded = encodeURIComponent(fallback);
	}
	return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

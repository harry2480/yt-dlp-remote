import { RECORDING_STATUSES, type RecordingResponse, type RecordingStatus } from '@app/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	canStopRecording,
	confirmStop,
	STOP_CONFIRM_MESSAGE,
	StopRecordingButton,
	StopRecordingError,
	sendStopRecording,
} from '@/features/history/stop-recording';
import { ApiError, UnreachableError } from '@/lib/api';
import { ActiveRecordingRow } from './dashboard-page';

/** ホームの「録画中・待機中」の行からの停止（要件定義 §12.3、FR-007） */

function recording(overrides: Partial<RecordingResponse> = {}): RecordingResponse {
	return {
		id: 'rec-1',
		scheduleId: null,
		videoId: 'dQw4w9WgXcQ',
		url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		title: '配信のタイトル',
		channelName: null,
		thumbnailUrl: null,
		status: 'recording',
		quality: '1080p',
		actualQuality: null,
		liveFromStart: true,
		waitForLive: true,
		maxWaitSeconds: null,
		endCondition: { type: 'stream_end' },
		notificationEnabled: false,
		stopReason: null,
		retryCount: 0,
		errorCode: null,
		errorMessage: null,
		protected: false,
		totalFileSize: 0,
		requestedAt: '2026-12-01T00:00:00.000Z',
		startedAt: '2026-12-01T00:00:00.000Z',
		finishedAt: null,
		createdAt: '2026-12-01T00:00:00.000Z',
		updatedAt: '2026-12-01T00:00:00.000Z',
		...overrides,
	};
}

function renderRow(value: RecordingResponse): string {
	return renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			<MemoryRouter>
				<ul>
					<ActiveRecordingRow recording={value} />
				</ul>
			</MemoryRouter>
		</QueryClientProvider>,
	);
}

const STOP_BUTTON = /<button[^>]*>停止<\/button>/;

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('止められる状態の判定', () => {
	it('未終了のうち、停止処理中・ファイル処理中を除いた状態だけ止められる', () => {
		const stoppable = RECORDING_STATUSES.filter((status) => canStopRecording(status));
		expect(stoppable).toEqual(['queued', 'waiting', 'starting', 'recording', 'retrying']);
	});
});

describe('ホームの録画中・待機中の行', () => {
	it.each<RecordingStatus>(['queued', 'waiting', 'starting', 'recording', 'retrying'])(
		'%s の録画には停止ボタンを出す',
		(status) => {
			expect(renderRow(recording({ status }))).toMatch(STOP_BUTTON);
		},
	);

	it.each<RecordingStatus>(['stopping', 'processing'])(
		'%s の録画には停止ボタンを出さない',
		(status) => {
			expect(renderRow(recording({ status }))).not.toContain('<button');
		},
	);

	it('名前は録画詳細へのリンクで、マウスを重ねなくても下線が出る', () => {
		const html = renderRow(recording());
		expect(html).toMatch(/<a [^>]*href="\/recordings\/rec-1"[^>]*>/);
		const link = html.match(/<a [^>]*class="([^"]*)"/)?.[1] ?? '';
		expect(link.split(' ')).toContain('underline');
		expect(html).toContain('配信のタイトル');
	});
});

describe('停止ボタンの表示', () => {
	it('送信中はボタンを無効にし、送信中と分かる文言にする', () => {
		const html = renderToStaticMarkup(
			<StopRecordingButton status="recording" pending onStop={() => {}} />,
		);
		expect(html).toContain('disabled=""');
		expect(html).toContain('停止中…');
	});

	it('失敗したら理由を出す', () => {
		const conflict = new ApiError(
			409,
			'RECORDING_NOT_STOPPABLE',
			'この録画は現在停止できない状態です',
		);
		expect(renderToStaticMarkup(<StopRecordingError error={conflict} />)).toBe(
			'<p role="alert" class="text-destructive text-xs">この録画は現在停止できない状態です</p>',
		);
		expect(renderToStaticMarkup(<StopRecordingError error={new UnreachableError()} />)).toContain(
			'Macに接続できないため、停止できませんでした。',
		);
		expect(renderToStaticMarkup(<StopRecordingError error={null} />)).toBe('');
	});
});

describe('停止の確認と送信', () => {
	it('確認で了承されたときだけ停止を送る', () => {
		const stop = vi.fn();
		const confirm = vi.fn(() => false);
		confirmStop(stop, confirm);
		expect(confirm).toHaveBeenCalledWith(STOP_CONFIRM_MESSAGE);
		expect(stop).not.toHaveBeenCalled();

		confirmStop(stop, () => true);
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it('停止の要求を POST /api/v1/recordings/:id/stop へ送る', async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(JSON.stringify({ id: 'rec-1', status: 'stopping' }), {
					status: 202,
					headers: { 'Content-Type': 'application/json' },
				}),
		);
		vi.stubGlobal('fetch', fetchMock);
		await expect(sendStopRecording('rec-1')).resolves.toEqual({ id: 'rec-1', status: 'stopping' });
		expect(fetchMock).toHaveBeenCalledWith(
			'/api/v1/recordings/rec-1/stop',
			expect.objectContaining({ method: 'POST' }),
		);
	});

	it('サーバーが停止を断ったら、その理由をエラーにする', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							error: {
								code: 'RECORDING_NOT_STOPPABLE',
								message: 'この録画は現在停止できない状態です',
							},
						}),
						{ status: 409, headers: { 'Content-Type': 'application/json' } },
					),
			),
		);
		await expect(sendStopRecording('rec-1')).rejects.toMatchObject({
			status: 409,
			code: 'RECORDING_NOT_STOPPABLE',
		});
	});
});

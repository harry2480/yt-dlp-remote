import { RECORDING_STATUSES } from '@app/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, UnreachableError } from '@/lib/api';
import {
	canStopRecording,
	confirmStop,
	STOP_CONFIRM_MESSAGE,
	StopRecordingButton,
	StopRecordingError,
	sendStopRecording,
} from './stop-recording';

/** 録画の停止（要件定義 §12.3、§12.6、FR-007） */

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('止められる状態の判定', () => {
	it('未終了のうち、停止処理中・ファイル処理中を除いた状態だけ止められる', () => {
		const stoppable = RECORDING_STATUSES.filter((status) => canStopRecording(status));
		expect(stoppable).toEqual(['queued', 'waiting', 'starting', 'recording', 'retrying']);
	});
});

describe('停止ボタンの表示', () => {
	it('見た目は「停止」で、読み上げでは録画名を含める', () => {
		const html = renderToStaticMarkup(
			<StopRecordingButton name="配信A" status="recording" pending={false} onStop={() => {}} />,
		);
		expect(html).toContain('aria-label="配信Aを停止"');
		expect(html).toMatch(/>停止<\/button>$/);
		expect(html).not.toContain('disabled=""');
	});

	it('送信中はボタンを無効にし、送信中と分かる文言にする', () => {
		const html = renderToStaticMarkup(
			<StopRecordingButton name="配信A" status="recording" pending onStop={() => {}} />,
		);
		expect(html).toContain('disabled=""');
		expect(html).toContain('aria-label="配信Aを停止中"');
		expect(html).toContain('停止中…');
	});

	it('止められない状態では出さない', () => {
		const html = renderToStaticMarkup(
			<StopRecordingButton name="配信A" status="stopping" pending={false} onStop={() => {}} />,
		);
		expect(html).toBe('');
	});
});

describe('停止の失敗の表示', () => {
	it('失敗したら理由を出す', () => {
		const conflict = new ApiError(
			409,
			'RECORDING_NOT_STOPPABLE',
			'この録画は現在停止できない状態です',
		);
		expect(renderToStaticMarkup(<StopRecordingError status="recording" error={conflict} />)).toBe(
			'<p role="alert" class="text-destructive text-xs">この録画は現在停止できない状態です</p>',
		);
		expect(
			renderToStaticMarkup(
				<StopRecordingError status="recording" error={new UnreachableError()} />,
			),
		).toContain('Macに接続できないため、停止できませんでした。');
	});

	it('失敗していなければ出さない', () => {
		expect(renderToStaticMarkup(<StopRecordingError status="recording" error={null} />)).toBe('');
	});

	it('失敗のあと状態が変わって止められなくなったら出さない', () => {
		const error = new UnreachableError();
		expect(renderToStaticMarkup(<StopRecordingError status="stopping" error={error} />)).toBe('');
		expect(renderToStaticMarkup(<StopRecordingError status="completed" error={error} />)).toBe('');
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

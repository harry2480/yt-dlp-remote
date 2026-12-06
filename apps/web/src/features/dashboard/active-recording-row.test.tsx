import type { RecordingResponse, RecordingStatus } from '@app/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ActiveRecordingRow } from './dashboard-page';

/** ホームの「録画中・待機中」の行（要件定義 §12.3、FR-007）。停止の処理は history/stop-recording.test.tsx で試す */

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

/** 見た目は「停止」、読み上げでは録画名を含む停止ボタン */
const STOP_BUTTON = /<button[^>]*aria-label="配信のタイトルを停止"[^>]*>停止<\/button>/;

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

import type { RecordingResponse } from '@app/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { HistoryRow } from './history-page';

/** 外部から取得したタイトル・ログの安全な表示（要件定義 §15.4） */

const HOSTILE_TITLE = '<img src=x onerror="alert(1)">配信';
const HOSTILE_CHANNEL = '<script>alert(2)</script>';
const HOSTILE_ERROR = '</p><iframe src="https://evil.example"></iframe>';

function recording(overrides: Partial<RecordingResponse> = {}): RecordingResponse {
	return {
		id: 'rec-1',
		scheduleId: null,
		videoId: 'dQw4w9WgXcQ',
		url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		title: HOSTILE_TITLE,
		channelName: HOSTILE_CHANNEL,
		thumbnailUrl: 'javascript:alert(3)',
		status: 'failed',
		quality: '1080p',
		actualQuality: null,
		liveFromStart: true,
		waitForLive: true,
		maxWaitSeconds: null,
		endCondition: { type: 'stream_end' },
		notificationEnabled: false,
		stopReason: null,
		retryCount: 0,
		errorCode: 'YTDLP_FAILED',
		errorMessage: HOSTILE_ERROR,
		protected: false,
		totalFileSize: 0,
		requestedAt: '2026-12-01T00:00:00.000Z',
		startedAt: null,
		finishedAt: null,
		createdAt: '2026-12-01T00:00:00.000Z',
		updatedAt: '2026-12-01T00:00:00.000Z',
		...overrides,
	};
}

function render(value: RecordingResponse): string {
	return renderToStaticMarkup(
		<MemoryRouter>
			<ul>
				<HistoryRow recording={value} />
			</ul>
		</MemoryRouter>,
	);
}

describe('外部から取得した文字列の表示', () => {
	it('タイトル・チャンネル名・エラーを文字として表示し、HTML として挿入しない', () => {
		const html = render(recording());
		expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;配信');
		expect(html).toContain('&lt;script&gt;alert(2)&lt;/script&gt;');
		expect(html).toContain('&lt;/p&gt;&lt;iframe');
		// 要素・属性として現れない（文字として現れるのは上のとおりエスケープ済み）
		expect(html).not.toMatch(/<script|<iframe|<img src=x|onerror="/i);
	});

	it('YouTube の画像でないサムネイルの URL は使わない', () => {
		const html = render(recording());
		expect(html).not.toContain('javascript:');
		expect(html).toContain('src="https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg"');
	});

	it('画面のコードで HTML を直接挿入しない', () => {
		const sources = import.meta.glob<string>(['/src/**/*.{ts,tsx}', '!/src/**/*.test.{ts,tsx}'], {
			query: '?raw',
			import: 'default',
			eager: true,
		});
		expect(Object.keys(sources).length).toBeGreaterThan(20);
		const offenders = Object.entries(sources)
			.filter(([, source]) =>
				/dangerouslySetInnerHTML|\.(inner|outer)HTML\s*=|insertAdjacentHTML|document\.write|srcdoc|createContextualFragment|DOMParser/.test(
					source,
				),
			)
			.map(([file]) => file);
		expect(offenders).toEqual([]);
	});
});

import { describe, expect, it } from 'vitest';
import { type HistoryFilter, historyQuery, thumbnailFor } from './history-query';

const base: HistoryFilter = {
	searchTarget: 'title',
	keyword: '',
	status: 'all',
	sort: 'newest',
	page: 0,
};

describe('historyQuery', () => {
	it('既定は新しい順で、検索語・状態を付けない', () => {
		expect(historyQuery(base)).toEqual({
			sort: 'createdAt',
			order: 'desc',
			limit: '30',
			offset: '0',
		});
	});

	it('検索対象・状態の分類・容量順・ページを反映する', () => {
		expect(
			historyQuery({
				searchTarget: 'channel',
				keyword: ' 朝 ',
				status: 'failure',
				sort: 'largest',
				page: 2,
			}),
		).toEqual({
			sort: 'size',
			order: 'desc',
			limit: '30',
			offset: '60',
			channel: '朝',
			status: 'failed,interrupted,missed',
		});
		expect(historyQuery({ ...base, status: 'cancelled' }).status).toBe('cancelled');
	});
});

describe('thumbnailFor', () => {
	it('YouTube の画像以外の URL は使わない', () => {
		expect(thumbnailFor({ videoId: 'abc', thumbnailUrl: 'https://evil.example/x.jpg' })).toBe(
			'https://i.ytimg.com/vi/abc/mqdefault.jpg',
		);
		expect(
			thumbnailFor({ videoId: 'abc', thumbnailUrl: 'https://i.ytimg.com/vi/abc/hq.jpg' }),
		).toBe('https://i.ytimg.com/vi/abc/hq.jpg');
	});
});

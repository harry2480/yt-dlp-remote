import type { RecordingStatus } from '@app/shared';

/** 履歴画面の検索条件（要件定義 §12.7） */
export type HistoryFilter = {
	searchTarget: 'title' | 'channel';
	keyword: string;
	status: 'all' | 'success' | 'failure' | RecordingStatus;
	sort: 'newest' | 'oldest' | 'largest' | 'smallest';
	page: number;
};

export const PAGE_SIZE = 30;

/** 結果の分類（成功・失敗）で絞り込むときのステータス */
const STATUS_GROUPS: Record<'success' | 'failure', RecordingStatus[]> = {
	success: ['completed', 'partial'],
	failure: ['failed', 'interrupted', 'missed'],
};

const SORTS: Record<HistoryFilter['sort'], { sort: string; order: string }> = {
	newest: { sort: 'createdAt', order: 'desc' },
	oldest: { sort: 'createdAt', order: 'asc' },
	largest: { sort: 'size', order: 'desc' },
	smallest: { sort: 'size', order: 'asc' },
};

/** 検索条件を GET /recordings のクエリにする */
export function historyQuery(filter: HistoryFilter): Record<string, string> {
	const query: Record<string, string> = {
		...SORTS[filter.sort],
		limit: String(PAGE_SIZE),
		offset: String(Math.max(0, filter.page) * PAGE_SIZE),
	};
	const keyword = filter.keyword.trim().slice(0, 200);
	if (keyword !== '') query[filter.searchTarget] = keyword;
	if (filter.status === 'success' || filter.status === 'failure') {
		query.status = STATUS_GROUPS[filter.status].join(',');
	} else if (filter.status !== 'all') {
		query.status = filter.status;
	}
	return query;
}

/** 一覧に出すサムネイル。保存されている YouTube の画像か、動画 ID から組み立てる */
export function thumbnailFor(recording: { videoId: string; thumbnailUrl: string | null }): string {
	if (recording.thumbnailUrl?.startsWith('https://i.ytimg.com/')) return recording.thumbnailUrl;
	return `https://i.ytimg.com/vi/${encodeURIComponent(recording.videoId)}/mqdefault.jpg`;
}

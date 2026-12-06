import type { RecordingListResponse, RecordingResponse } from '@app/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { PageHeader } from '@/components/layout/page-header';
import { RECORDINGS_KEY } from '@/features/events/event-effects';
import { useDebouncedValue } from '@/features/new-recording/use-debounced-value';
import { apiFetch } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import {
	formatBytes,
	formatDuration,
	RECORDING_STATUS_LABELS,
	recordingDurationSeconds,
} from '@/lib/labels';
import { cn } from '@/lib/utils';
import { type HistoryFilter, historyQuery, PAGE_SIZE, thumbnailFor } from './history-query';

const STATUS_OPTIONS: { value: HistoryFilter['status']; label: string }[] = [
	{ value: 'all', label: 'すべて' },
	{ value: 'success', label: '成功（正常完了・部分成功）' },
	{ value: 'failure', label: '失敗（失敗・中断・期限超過）' },
	{ value: 'completed', label: '正常完了' },
	{ value: 'partial', label: '部分成功' },
	{ value: 'failed', label: '録画失敗' },
	{ value: 'interrupted', label: '中断' },
	{ value: 'cancelled', label: '取消' },
	{ value: 'missed', label: '期限超過' },
	{ value: 'recording', label: '録画中' },
	{ value: 'waiting', label: '配信開始待ち' },
];

const SORT_OPTIONS: { value: HistoryFilter['sort']; label: string }[] = [
	{ value: 'newest', label: '新しい順' },
	{ value: 'oldest', label: '古い順' },
	{ value: 'largest', label: '容量の大きい順' },
	{ value: 'smallest', label: '容量の小さい順' },
];

const FAILED = new Set(['failed', 'interrupted', 'missed']);
const CONTROL_CLASS = 'h-10 rounded-input border bg-background px-3 text-sm';

export function StatusBadge({ status }: { status: RecordingResponse['status'] }) {
	return (
		<span
			className={cn(
				'shrink-0 rounded-pill px-2 py-0.5 text-xs',
				FAILED.has(status) ? 'bg-destructive/10 text-destructive' : 'bg-muted',
			)}
		>
			{RECORDING_STATUS_LABELS[status]}
		</span>
	);
}

export function HistoryRow({ recording }: { recording: RecordingResponse }) {
	const duration = recordingDurationSeconds(recording);
	const date = recording.startedAt ?? recording.createdAt;
	return (
		<li>
			<Link to={`/recordings/${recording.id}`} className="flex gap-3 p-3 hover:bg-accent/50">
				<img
					src={thumbnailFor(recording)}
					alt=""
					loading="lazy"
					referrerPolicy="no-referrer"
					className="aspect-video w-28 shrink-0 rounded-md bg-muted object-cover"
				/>
				<div className="min-w-0 flex-1 space-y-0.5">
					<div className="flex items-start justify-between gap-2">
						<p className="break-words font-medium text-sm">
							{recording.title ?? recording.videoId}
						</p>
						<div className="flex shrink-0 items-center gap-1">
							{recording.protected && (
								<span className="inline-flex items-center gap-0.5 rounded-pill bg-muted px-2 py-0.5 text-xs">
									<Lock aria-hidden className="size-3" />
									保護
								</span>
							)}
							<StatusBadge status={recording.status} />
						</div>
					</div>
					{recording.channelName && (
						<p className="text-muted-foreground text-xs">{recording.channelName}</p>
					)}
					<p className="text-muted-foreground text-xs">
						{formatDateTime(new Date(date))}
						{duration !== null && ` ・ ${formatDuration(duration)}`}
						{recording.totalFileSize > 0 && ` ・ ${formatBytes(recording.totalFileSize)}`}
						{` ・ ${recording.actualQuality ?? recording.quality}`}
					</p>
					{recording.errorMessage && FAILED.has(recording.status) && (
						<p className="line-clamp-2 text-destructive text-xs">{recording.errorMessage}</p>
					)}
				</div>
			</Link>
		</li>
	);
}

/** 履歴画面（要件定義 §12.7、FR-011）。削除は録画詳細画面で行う */
export function HistoryPage() {
	const [filter, setFilter] = useState<HistoryFilter>({
		searchTarget: 'title',
		keyword: '',
		status: 'all',
		sort: 'newest',
		page: 0,
	});
	const keyword = useDebouncedValue(filter.keyword, 400);
	const params = historyQuery({ ...filter, keyword });
	const list = useQuery({
		queryKey: [...RECORDINGS_KEY, params],
		queryFn: () => apiFetch<RecordingListResponse>(`/recordings?${new URLSearchParams(params)}`),
		placeholderData: keepPreviousData,
	});

	function change<K extends keyof HistoryFilter>(key: K, value: HistoryFilter[K]) {
		// 条件を変えたら先頭のページに戻る
		setFilter((previous) => ({
			...previous,
			[key]: value,
			page: key === 'page' ? (value as number) : 0,
		}));
	}

	const total = list.data?.total ?? 0;
	const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
	// 件数が減って今のページが無くなったら、最後のページへ戻す
	useEffect(() => {
		if (list.data && filter.page >= pages) {
			setFilter((previous) => ({ ...previous, page: pages - 1 }));
		}
	}, [list.data, filter.page, pages]);

	return (
		<section>
			<PageHeader title="履歴" />
			<div className="mb-4 flex flex-wrap gap-2">
				<select
					aria-label="検索の対象"
					value={filter.searchTarget}
					onChange={(event) =>
						change('searchTarget', event.target.value as HistoryFilter['searchTarget'])
					}
					className={CONTROL_CLASS}
				>
					<option value="title">タイトル</option>
					<option value="channel">チャンネル</option>
				</select>
				<input
					type="search"
					aria-label="検索語"
					placeholder="検索"
					value={filter.keyword}
					onChange={(event) => change('keyword', event.target.value)}
					className={cn(CONTROL_CLASS, 'min-w-0 flex-1')}
				/>
				<select
					aria-label="状態"
					value={filter.status}
					onChange={(event) => change('status', event.target.value as HistoryFilter['status'])}
					className={CONTROL_CLASS}
				>
					{STATUS_OPTIONS.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</select>
				<select
					aria-label="並び順"
					value={filter.sort}
					onChange={(event) => change('sort', event.target.value as HistoryFilter['sort'])}
					className={CONTROL_CLASS}
				>
					{SORT_OPTIONS.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</select>
			</div>

			{list.isPending ? (
				<p className="text-muted-foreground text-sm">読み込み中…</p>
			) : !list.data ? (
				<p role="alert" className="text-destructive text-sm">
					履歴を取得できませんでした。
				</p>
			) : list.data.items.length === 0 ? (
				<p className="text-muted-foreground text-sm">該当する録画はありません。</p>
			) : (
				<>
					<p className="mb-2 text-muted-foreground text-xs">{total} 件</p>
					<ul className="divide-y rounded-card border bg-card">
						{list.data.items.map((recording) => (
							<HistoryRow key={recording.id} recording={recording} />
						))}
					</ul>
					{pages > 1 && (
						<div className="mt-4 flex items-center justify-center gap-3 text-sm">
							<button
								type="button"
								disabled={filter.page === 0}
								onClick={() => change('page', filter.page - 1)}
								className="rounded-md border px-3 py-1.5 disabled:opacity-50"
							>
								前へ
							</button>
							<span>
								{filter.page + 1} / {pages}
							</span>
							<button
								type="button"
								disabled={filter.page + 1 >= pages}
								onClick={() => change('page', filter.page + 1)}
								className="rounded-md border px-3 py-1.5 disabled:opacity-50"
							>
								次へ
							</button>
						</div>
					)}
				</>
			)}
		</section>
	);
}

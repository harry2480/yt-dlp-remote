import type {
	RecordingListResponse,
	RecordingResponse,
	ResolveMetadataResponse,
	ScheduleListResponse,
} from '@app/shared';
import { useQuery } from '@tanstack/react-query';
import { RECORDINGS_KEY, SCHEDULES_KEY } from '@/features/events/event-effects';
import { apiFetch, apiSend } from '@/lib/api';

/** これからの予約（開始日時の昇順） */
export function useUpcomingSchedules() {
	return useQuery({
		queryKey: [...SCHEDULES_KEY, { status: 'scheduled' }],
		queryFn: () => apiFetch<ScheduleListResponse>('/schedules?status=scheduled&limit=500'),
	});
}

/** 終わった予約（新しい順） */
export function usePastSchedules(limit: number) {
	return useQuery({
		queryKey: [...SCHEDULES_KEY, { status: 'past', limit }],
		queryFn: () =>
			apiFetch<ScheduleListResponse>(
				`/schedules?status=dispatched,cancelled,missed,failed&order=desc&limit=${limit}`,
			),
	});
}

/** 予約から作られた録画を、予約 ID ごとにまとめて取る（行ごとに API を呼ばない） */
export function useScheduleRecordings(scheduleIds: string[]) {
	const ids = [...scheduleIds].sort();
	return useQuery({
		queryKey: [...RECORDINGS_KEY, { scheduleIds: ids }],
		queryFn: () =>
			apiFetch<RecordingListResponse>(
				`/recordings?scheduleId=${ids.map(encodeURIComponent).join(',')}&limit=100`,
			),
		select: (data) => {
			const map = new Map<string, RecordingResponse>();
			for (const item of data.items) {
				if (item.scheduleId && !map.has(item.scheduleId)) map.set(item.scheduleId, item);
			}
			return map;
		},
		enabled: ids.length > 0,
	});
}

/** 動画のタイトル。予約にはタイトルを保存していないため、これからの予約だけメタデータ API から取る */
export function useVideoTitle(url: string) {
	return useQuery({
		queryKey: ['metadata', url],
		queryFn: () => apiSend<ResolveMetadataResponse>('POST', '/metadata/resolve', { url }),
		select: (data) => data.metadata?.title ?? null,
		staleTime: 30 * 60_000,
		retry: false,
	});
}

/**
 * 配信開始待ち（waiting）への変化は SSE で通知されない（api.md §6.1）ため、
 * 待っている録画がある間はホームと同じ間隔で取り直す（要件定義 §20.1）
 */
const WAITING_REFETCH_INTERVAL_MS = 2_000;

/** 配信開始待機で登録し、まだ録画を始めていない（配信の開始を待っている）とみなす状態 */
const WAITING_STATUSES = ['queued', 'waiting', 'retrying', 'starting'] as const;

/**
 * 配信開始待機で登録し、配信の開始を待っている録画を予約画面に出すかを決める。
 * 配信開始前に再試行した待機は retrying・starting のまま待ち続ける（要件定義 §7）ため、
 * 一度も録画を始めていない（startedAt が null）ものも含める
 */
export function isStandaloneWaitingRecording(recording: RecordingResponse): boolean {
	if (recording.scheduleId !== null || !recording.waitForLive) return false;
	if (recording.startedAt !== null) return false;
	return (WAITING_STATUSES as readonly string[]).includes(recording.status);
}

/** 配信の開始を待っている録画（古い順）。予約から作られたものは「終わった予約」に出るので除く */
export function useWaitingRecordings() {
	return useQuery({
		queryKey: [...RECORDINGS_KEY, { waiting: true }],
		queryFn: () =>
			apiFetch<RecordingListResponse>(
				`/recordings?status=${WAITING_STATUSES.join(',')}&sort=createdAt&order=asc&limit=100`,
			),
		select: (data) => data.items.filter(isStandaloneWaitingRecording),
		// state.data は select をかける前のデータなので、表示する録画があるときだけ取り直す
		refetchInterval: (query) =>
			query.state.data?.items.some(isStandaloneWaitingRecording)
				? WAITING_REFETCH_INTERVAL_MS
				: false,
	});
}

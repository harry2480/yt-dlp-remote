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

import type {
	RecordingListResponse,
	ResolveMetadataResponse,
	ScheduleListResponse,
} from '@app/shared';
import { useQuery } from '@tanstack/react-query';
import { RECORDINGS_KEY, SCHEDULES_KEY } from '@/features/events/event-effects';
import { apiFetch, apiSend } from '@/lib/api';

/** 予約の一覧（開始日時の昇順） */
export function useSchedules() {
	return useQuery({
		queryKey: [...SCHEDULES_KEY, { limit: 500 }],
		queryFn: () => apiFetch<ScheduleListResponse>('/schedules?limit=500'),
	});
}

/** 予約から作られた録画（実行を始めた予約だけ） */
export function useScheduleRecording(scheduleId: string, enabled: boolean) {
	return useQuery({
		queryKey: [...RECORDINGS_KEY, { scheduleId }],
		queryFn: () =>
			apiFetch<RecordingListResponse>(
				`/recordings?scheduleId=${encodeURIComponent(scheduleId)}&limit=1`,
			),
		select: (data) => data.items[0] ?? null,
		enabled,
	});
}

/** 動画のタイトル。予約にはタイトルを保存していないため、メタデータ API から取る */
export function useVideoTitle(url: string) {
	return useQuery({
		queryKey: ['metadata', url],
		queryFn: () => apiSend<ResolveMetadataResponse>('POST', '/metadata/resolve', { url }),
		select: (data) => data.metadata?.title ?? null,
		staleTime: 30 * 60_000,
		retry: false,
	});
}

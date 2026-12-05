import {
	ACTIVE_RECORDING_STATUSES,
	type DependenciesResponse,
	type RecordingListResponse,
	type RecordingStatus,
	type ScheduleListResponse,
	type SettingsResponse,
	type StorageStatusResponse,
} from '@app/shared';
import { useQuery } from '@tanstack/react-query';
import {
	RECORDINGS_KEY,
	SCHEDULES_KEY,
	STORAGE_KEY,
	SYSTEM_KEY,
} from '@/features/events/event-effects';
import { apiFetch } from '@/lib/api';

/** 終了した録画のステータス（直近の結果に表示する） */
const FINISHED_STATUSES = [
	'completed',
	'partial',
	'failed',
	'interrupted',
	'cancelled',
	'missed',
] as const satisfies readonly RecordingStatus[];

const RECENT_RESULT_LIMIT = 5;

function recordingsQuery(params: Record<string, string>) {
	const search = new URLSearchParams(params).toString();
	return {
		queryKey: [...RECORDINGS_KEY, params],
		queryFn: () => apiFetch<RecordingListResponse>(`/recordings?${search}`),
	};
}

/** 未終了の録画（古い順） */
export function useActiveRecordings() {
	return useQuery(
		recordingsQuery({
			status: ACTIVE_RECORDING_STATUSES.join(','),
			sort: 'createdAt',
			order: 'asc',
			limit: '100',
		}),
	);
}

/** 直近に終わった録画 */
export function useRecentResults() {
	return useQuery(
		recordingsQuery({
			status: FINISHED_STATUSES.join(','),
			sort: 'finishedAt',
			order: 'desc',
			limit: String(RECENT_RESULT_LIMIT),
		}),
	);
}

/** 次に実行する予約（開始日時の昇順の先頭） */
export function useNextSchedule() {
	return useQuery({
		queryKey: [...SCHEDULES_KEY, { status: 'scheduled', limit: 1 }],
		queryFn: () => apiFetch<ScheduleListResponse>('/schedules?status=scheduled&limit=1'),
		select: (data) => data.items[0] ?? null,
	});
}

export function useStorageStatus() {
	return useQuery({
		queryKey: STORAGE_KEY,
		queryFn: () => apiFetch<StorageStatusResponse>('/system/storage'),
	});
}

export function useDependencies() {
	return useQuery({
		queryKey: [...SYSTEM_KEY, 'dependencies'],
		queryFn: () => apiFetch<DependenciesResponse>('/system/dependencies'),
		staleTime: 60_000,
	});
}

export function useSettings() {
	return useQuery({
		queryKey: ['settings'],
		queryFn: () => apiFetch<SettingsResponse>('/settings'),
	});
}

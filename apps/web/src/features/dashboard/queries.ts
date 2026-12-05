import {
	ACTIVE_RECORDING_STATUSES,
	type DependenciesResponse,
	type RecordingListResponse,
	type RecordingStatus,
	type ScheduleListResponse,
	type SettingsResponse,
	type StorageStatusResponse,
	type SystemInfoResponse,
} from '@app/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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

/**
 * 未終了の録画がある間の取り直し間隔。配信開始待ち（waiting）・起動準備中・ファイル処理中への変化は
 * SSE で通知されない（api.md §6.1）ため、2 秒以内に反映するよう取り直す（要件定義 §20.1）
 */
const ACTIVE_REFETCH_INTERVAL_MS = 2_000;

function recordingsQuery(params: Record<string, string>) {
	const search = new URLSearchParams(params).toString();
	return {
		queryKey: [...RECORDINGS_KEY, params],
		queryFn: () => apiFetch<RecordingListResponse>(`/recordings?${search}`),
	};
}

/** 未終了の録画（古い順） */
export function useActiveRecordings() {
	return useQuery({
		...recordingsQuery({
			status: ACTIVE_RECORDING_STATUSES.join(','),
			sort: 'createdAt',
			order: 'asc',
			limit: '100',
		}),
		refetchInterval: (query) =>
			(query.state.data?.items.length ?? 0) > 0 ? ACTIVE_REFETCH_INTERVAL_MS : false,
	});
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

const DEPENDENCIES_KEY = ['system', 'dependencies'] as const;

export function useDependencies() {
	return useQuery({
		queryKey: DEPENDENCIES_KEY,
		queryFn: () => apiFetch<DependenciesResponse>('/system/dependencies'),
		staleTime: 60_000,
	});
}

/** 依存ツールを確かめ直す（サーバーの使い回しを使わない） */
export function useRecheckDependencies() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => apiFetch<DependenciesResponse>('/system/dependencies?refresh=true'),
		onSuccess: (data) => queryClient.setQueryData(DEPENDENCIES_KEY, data),
	});
}

/** システム情報と電源の状態。電源の切り替えは通知されないため、30 秒ごとに取り直す */
export function useSystemInfo() {
	return useQuery({
		queryKey: SYSTEM_KEY,
		queryFn: () => apiFetch<SystemInfoResponse>('/system'),
		refetchInterval: 30_000,
	});
}

export const SETTINGS_KEY = ['settings'] as const;

export function useSettings() {
	return useQuery({
		queryKey: SETTINGS_KEY,
		queryFn: () => apiFetch<SettingsResponse>('/settings'),
	});
}

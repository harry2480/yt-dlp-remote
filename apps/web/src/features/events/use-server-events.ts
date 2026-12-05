import { API_BASE_PATH, SERVER_EVENT_TYPES } from '@app/shared';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { SESSION_QUERY_KEY } from '@/features/auth/session';
import {
	eventEffect,
	PROGRESS_KEY,
	RECORDINGS_KEY,
	SCHEDULES_KEY,
	STORAGE_KEY,
	SYSTEM_KEY,
} from './event-effects';

/** サーバーが接続を閉じた（認証切れ・接続数の上限など）あと、つなぎ直すまでの待ち時間 */
const RECONNECT_DELAY_MS = 5_000;

type ProgressMap = Record<string, string>;

function applyEvent(queryClient: QueryClient, type: string, raw: string) {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return;
	}
	const effect = eventEffect(type, data);
	for (const queryKey of effect.invalidate) void queryClient.invalidateQueries({ queryKey });
	const progress = effect.progress;
	if (progress) {
		queryClient.setQueryData<ProgressMap>(PROGRESS_KEY, (previous = {}) => {
			const next = { ...previous };
			if (progress.message === null) delete next[progress.recordingId];
			else next[progress.recordingId] = progress.message;
			return next;
		});
	}
}

/**
 * SSE（GET /api/v1/events）を購読し、録画・予約の変化を画面へ反映する（要件定義 §20.1：2 秒以内）。
 * 切断したら再接続し、つながり直したら接続していなかった間の変化を API から取り直す。
 */
export function useServerEvents(): void {
	const queryClient = useQueryClient();
	useEffect(() => {
		// 進捗行は画面に表示していない間も捨てない
		queryClient.setQueryDefaults(PROGRESS_KEY, {
			staleTime: Number.POSITIVE_INFINITY,
			gcTime: Number.POSITIVE_INFINITY,
		});
		let source: EventSource | undefined;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		let connectedBefore = false;
		let disposed = false;

		function connect() {
			source = new EventSource(`${API_BASE_PATH}/events`);
			source.addEventListener('open', () => {
				// 取得してから接続するまで（再接続なら切れていた間）の変化を取り直す。
				// 進捗行はイベントでしか届かないため取り直さない
				const keys = connectedBefore
					? null
					: [RECORDINGS_KEY, SCHEDULES_KEY, STORAGE_KEY, SYSTEM_KEY];
				connectedBefore = true;
				if (keys) {
					for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
					return;
				}
				void queryClient.invalidateQueries({
					predicate: (query) =>
						query.queryKey[0] !== SESSION_QUERY_KEY[0] && query.queryKey[0] !== PROGRESS_KEY[0],
				});
			});
			for (const type of SERVER_EVENT_TYPES) {
				source.addEventListener(type, (event) => applyEvent(queryClient, type, event.data));
			}
			source.addEventListener('error', () => {
				// 一時的な切断はブラウザが自動でつなぎ直す。サーバーが拒否した場合（CLOSED）だけ自分でつなぎ直す
				if (!source || source.readyState !== EventSource.CLOSED || disposed) return;
				// セッションが失効していればログイン画面へ移る
				void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
				retryTimer = setTimeout(connect, RECONNECT_DELAY_MS);
			});
		}

		connect();
		return () => {
			disposed = true;
			clearTimeout(retryTimer);
			source?.close();
		};
	}, [queryClient]);
}

/** SSE で受け取った録画の進捗行（録画 ID ごと） */
export function useRecordingProgress(): ProgressMap {
	const queryClient = useQueryClient();
	const { data } = useQuery<ProgressMap>({
		queryKey: PROGRESS_KEY,
		// 取り直しても、受け取った進捗行を消さない
		queryFn: () => queryClient.getQueryData<ProgressMap>(PROGRESS_KEY) ?? {},
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: Number.POSITIVE_INFINITY,
	});
	return data ?? {};
}

import type { SessionResponse } from '@app/shared';
import { type QueryClient, useQuery } from '@tanstack/react-query';
import { ApiError, apiFetch, apiSend } from '@/lib/api';

/**
 * ログイン状態（要件定義 §15.2）。セッションは HttpOnly の Cookie で、画面からは
 * GET /auth/session の結果だけを見る。未ログインは null。
 */

export const SESSION_QUERY_KEY = ['auth', 'session'] as const;

async function fetchSession(): Promise<SessionResponse | null> {
	try {
		return await apiFetch<SessionResponse>('/auth/session');
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) return null;
		throw error;
	}
}

export function useSession() {
	return useQuery({ queryKey: SESSION_QUERY_KEY, queryFn: fetchSession, staleTime: 60_000 });
}

export function login(password: string): Promise<SessionResponse> {
	return apiSend<SessionResponse>('POST', '/auth/login', { password });
}

/**
 * 未ログインの状態にする。先にセッションを null にしてログイン画面へ移し、そのあとで他の情報を捨てる
 * （clear() で先に消すと、表示中の画面が古いセッションを持ったまま遷移しない）
 */
export function resetToLoggedOut(queryClient: QueryClient): void {
	queryClient.setQueryData(SESSION_QUERY_KEY, null);
	queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== SESSION_QUERY_KEY[0] });
}

/** ログアウトしてセッションを失効させる。失効できた場合だけ画面の情報を捨てる */
export async function logout(queryClient: QueryClient): Promise<void> {
	await apiSend<void>('POST', '/auth/logout');
	resetToLoggedOut(queryClient);
}

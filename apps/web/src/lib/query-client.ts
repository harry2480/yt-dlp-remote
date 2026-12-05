import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { SESSION_QUERY_KEY } from '@/features/auth/session';
import { ApiError, isUnauthenticated, UnreachableError } from './api';

/**
 * サーバー状態の取得（TanStack Query）。
 * 状態の変化は SSE で知らせ、詳細は API から取り直すため、自動の再取得は控えめにする。
 *
 * 変更系（予約の登録など）は、サーバーの応答を受け取るまで登録済みとして扱わない（要件定義 §12.9）。
 * そのため楽観的更新はせず、接続できないときは一時停止させずにすぐ失敗させる（networkMode: 'always'）。
 * 自動の再送もしない（同じ予約を二重に登録しないため）。
 */
export function createQueryClient(): QueryClient {
	// 他の API でセッション切れが分かったら、ログイン状態を未ログインにする（ログイン画面へ移る）
	const onError = (error: unknown) => {
		if (isUnauthenticated(error)) client.setQueryData(SESSION_QUERY_KEY, null);
	};
	const client: QueryClient = new QueryClient({
		queryCache: new QueryCache({ onError }),
		mutationCache: new MutationCache({ onError }),
		defaultOptions: {
			queries: {
				staleTime: 10_000,
				networkMode: 'always',
				// 認証切れなど、取り直しても直らないエラーは繰り返さない
				retry: (failureCount, error) =>
					!(error instanceof ApiError && error.status < 500) &&
					!(error instanceof UnreachableError) &&
					failureCount < 2,
			},
			mutations: { networkMode: 'always', retry: false },
		},
	});
	return client;
}

import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './api';

/**
 * サーバー状態の取得（TanStack Query）。
 * 状態の変化は SSE で知らせ、詳細は API から取り直すため、自動の再取得は控えめにする。
 */
export function createQueryClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 10_000,
				// 認証切れなど、取り直しても直らないエラーは繰り返さない
				retry: (failureCount, error) =>
					!(error instanceof ApiError && error.status < 500) && failureCount < 2,
			},
		},
	});
}

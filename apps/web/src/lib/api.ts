import { API_BASE_PATH, type ApiErrorResponse } from '@app/shared';

/**
 * API の呼び出し（要件定義 §2.2）。画面と同じオリジンの /api/v1 を呼ぶ。
 * 認証は HttpOnly の Cookie で行うため、トークンを JavaScript で扱わない。
 */

export class ApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly details?: unknown,
	) {
		super(message);
		this.name = 'ApiError';
	}
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
	const headers = new Headers(init.headers);
	if (init.body !== undefined && !headers.has('Content-Type')) {
		headers.set('Content-Type', 'application/json');
	}
	const res = await fetch(`${API_BASE_PATH}${path}`, {
		...init,
		headers,
		credentials: 'same-origin',
	});
	if (res.status === 204) return undefined as T;
	const body = (await res.json().catch(() => undefined)) as unknown;
	if (!res.ok) {
		const error = (body as ApiErrorResponse | undefined)?.error;
		throw new ApiError(
			res.status,
			error?.code ?? 'UNKNOWN_ERROR',
			error?.message ?? `サーバーがエラーを返しました（${res.status}）`,
			error?.details,
		);
	}
	return body as T;
}

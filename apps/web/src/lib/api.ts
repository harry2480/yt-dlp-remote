import { API_BASE_PATH, type ApiErrorResponse } from '@app/shared';
import { markReachable, markUnreachable } from './connection';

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

/**
 * Mac（サーバー）に届かなかったことを表すエラー（要件定義 §12.9）。
 * 電源 OFF・スリープ・ネットワーク切断はブラウザから区別できないため、まとめて扱う
 */
export class UnreachableError extends Error {
	constructor() {
		super('Macに接続できません');
		this.name = 'UnreachableError';
	}
}

/** 中継（Tailscale Serve）がサーバーに届かなかったときに返すステータス */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

function isApiErrorBody(body: unknown): body is ApiErrorResponse {
	return (
		typeof body === 'object' &&
		body !== null &&
		typeof (body as { error?: { code?: unknown } }).error?.code === 'string'
	);
}

/** API を呼び、HTTP ステータスと本文を返す（201 と 200 の違いを画面で扱うとき用） */
export async function apiRequest<T>(
	path: string,
	init: RequestInit = {},
): Promise<{ status: number; data: T }> {
	const headers = new Headers(init.headers);
	if (typeof init.body === 'string' && !headers.has('Content-Type')) {
		headers.set('Content-Type', 'application/json');
	}
	let res: Response;
	try {
		res = await fetch(`${API_BASE_PATH}${path}`, {
			...init,
			headers,
			credentials: 'same-origin',
		});
	} catch (error) {
		// 呼び出し側が中断した場合は接続の問題として扱わない
		if (error instanceof DOMException && error.name === 'AbortError') throw error;
		markUnreachable();
		throw new UnreachableError();
	}
	const body = (await res.json().catch(() => undefined)) as unknown;
	if (!res.ok && GATEWAY_STATUSES.has(res.status) && !isApiErrorBody(body)) {
		markUnreachable();
		throw new UnreachableError();
	}
	markReachable(res.ok);
	if (res.status === 204) return { status: 204, data: undefined as T };
	if (!res.ok) {
		const error = isApiErrorBody(body) ? body.error : undefined;
		throw new ApiError(
			res.status,
			error?.code ?? 'UNKNOWN_ERROR',
			error?.message ?? `サーバーがエラーを返しました（${res.status}）`,
			error?.details,
		);
	}
	return { status: res.status, data: body as T };
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
	return (await apiRequest<T>(path, init)).data;
}

/** JSON を送る本文を作る */
export function jsonBody(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body?: unknown): RequestInit {
	return { method, body: body === undefined ? undefined : JSON.stringify(body) };
}

/** JSON を送る変更系の呼び出し */
export function apiSend<T>(
	method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
	path: string,
	body?: unknown,
) {
	return apiFetch<T>(path, jsonBody(method, body));
}

/** 未認証（セッション切れ）を表すエラーか */
export function isUnauthenticated(error: unknown): boolean {
	return error instanceof ApiError && error.status === 401 && error.code === 'UNAUTHENTICATED';
}

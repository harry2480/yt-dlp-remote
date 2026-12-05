import type { ApiErrorResponse } from '@app/shared';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** 構造化エラーレスポンスを返す（§11.1、§11.8） */
export function errorResponse(
	c: Context,
	status: ContentfulStatusCode,
	code: string,
	message: string,
	details?: unknown,
) {
	const body: ApiErrorResponse = {
		error: { code, message, ...(details === undefined ? {} : { details }) },
	};
	return c.json(body, status);
}

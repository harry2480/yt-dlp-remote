import type { Context, ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { RequestIdVariables } from './request-id';

/**
 * 未処理の例外を構造化ログに記録し、内部情報を含まないエラーレスポンスを返す（要件定義 §11.1、§23.2）。
 * Hono 既定の console.error を通さず、マスキング済みのロガーへ出力する。
 */
export const errorHandler: ErrorHandler<{ Variables: RequestIdVariables }> = (error, c) => {
	if (error instanceof HTTPException) {
		return error.getResponse();
	}
	logger(c).error({ err: error, errorCode: 'INTERNAL_ERROR' }, '未処理の例外が発生しました');
	return c.json({ error: { code: 'INTERNAL_ERROR', message: '内部エラーが発生しました' } }, 500);
};

function logger(c: Context<{ Variables: RequestIdVariables }>) {
	return c.get('logger');
}

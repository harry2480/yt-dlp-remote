import { API_BASE_PATH } from '@app/shared';

/** サーバーの起動情報。HTTP サーバーの実装は録画 API（#24）で追加する。 */
export function describeServer(): { apiBasePath: string } {
	return { apiBasePath: API_BASE_PATH };
}

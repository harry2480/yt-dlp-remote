import { API_BASE_PATH } from '@app/shared';

/**
 * サーバーの起動情報。
 * HTTP サーバー・録画ワーカーの起動と SIGTERM での停止は、Web UI の配信（#42）とあわせて追加する。
 */
export function describeServer(): { apiBasePath: string } {
	return { apiBasePath: API_BASE_PATH };
}

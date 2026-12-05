import {
	READ_ONLY_SETTING_KEYS,
	type SettingsResponse,
	updateSettingsRequestSchema,
} from '@app/shared';
import { Hono } from 'hono';
import type { AppDatabase } from '../database/client';
import type { RequestIdVariables } from '../middleware/request-id';
import { type ReadOnlySettings, readSettings, updateSettings } from '../services/settings-service';
import { errorResponse } from './errors';

/**
 * 設定 API（要件定義 §11.5、§12.8、§19）。
 * server_host などのネットワーク設定と保存先の許可ルートは変更できない。
 * 変更した設定を動いている録画ワーカーなどへ反映するのは、起動処理の配線（#42）で行う
 */
type SettingsRoutesDeps = {
	db: AppDatabase;
	/** 変更できない設定の実際の値 */
	readOnly?: Partial<ReadOnlySettings>;
};

export function createSettingsRoutes(deps: SettingsRoutesDeps) {
	const app = new Hono<{ Variables: RequestIdVariables }>();

	function current(logger: RequestIdVariables['logger']) {
		return readSettings({
			db: deps.db,
			readOnly: deps.readOnly,
			onInvalid: (key) =>
				logger
					.child({ category: 'app' })
					.warn(
						{ key, errorCode: 'INVALID_SETTING' },
						'保存された設定値が正しくないため既定値を使います',
					),
		});
	}

	function respond(settings: SettingsResponse['settings']): SettingsResponse {
		return { settings, readOnly: [...READ_ONLY_SETTING_KEYS] };
	}

	app.get('/', (c) => c.json(respond(current(c.get('logger')))));

	app.patch('/', async (c) => {
		const body = await c.req.json().catch(() => undefined);
		if (body && typeof body === 'object') {
			const readOnly = Object.keys(body).filter((key) =>
				(READ_ONLY_SETTING_KEYS as readonly string[]).includes(key),
			);
			if (readOnly.length > 0) {
				return errorResponse(c, 400, 'SETTING_NOT_EDITABLE', 'この設定は画面から変更できません', {
					keys: readOnly,
				});
			}
		}
		const parsed = updateSettingsRequestSchema.safeParse(body);
		if (!parsed.success) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'入力内容が正しくありません',
				parsed.error.issues,
			);
		}
		const result = updateSettings({ db: deps.db }, parsed.data, current(c.get('logger')));
		if (!result.ok) {
			return errorResponse(
				c,
				400,
				'VALIDATION_ERROR',
				'リトライの最大待機時間は初回の待機時間以上にしてください',
			);
		}
		if (result.changed.length > 0) {
			c.get('logger')
				.child({ category: 'app' })
				.info({ keys: result.changed }, '設定を変更しました');
		}
		return c.json(respond(current(c.get('logger'))));
	});

	return app;
}

import { randomUUID } from 'node:crypto';
import {
	DEFAULT_SETTINGS,
	type EditableSettings,
	editableSettingSchemas,
	type Settings,
	type UpdateSettingsRequest,
} from '@app/shared';
import { eq, sql } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { events, sessions, settings } from '../database/schema';

/**
 * システム設定の読み書き（要件定義 §19、§9.5）。
 * DB には既定値と違う項目だけを JSON で保存する（既定値に戻した項目は行を消す）。変更できない設定（server_host など）は
 * DB に保存せず、起動時の実際の値を返す。
 */

type ServiceDeps = {
	db: AppDatabase;
	now?: () => Date;
	newId?: () => string;
};

type EditableKey = keyof EditableSettings;

function isEditableKey(key: string): key is EditableKey {
	return Object.hasOwn(editableSettingSchemas, key);
}

/** 変更できない設定の実際の値（起動時の設定から渡す） */
export type ReadOnlySettings = Pick<Settings, 'server_host' | 'server_port'>;

/**
 * 現在の設定を読む。DB の値が壊れている・範囲外の場合は既定値を使い、onInvalid で知らせる
 */
export function readSettings(
	deps: ServiceDeps & {
		readOnly?: Partial<ReadOnlySettings>;
		onInvalid?: (key: string) => void;
	},
): Settings {
	const result: Settings = { ...DEFAULT_SETTINGS, ...deps.readOnly };
	const values = result as Record<string, unknown>;
	for (const row of deps.db.select().from(settings).all()) {
		if (!isEditableKey(row.key)) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(row.value);
		} catch {
			deps.onInvalid?.(row.key);
			continue;
		}
		const checked = editableSettingSchemas[row.key].safeParse(parsed);
		if (!checked.success) {
			deps.onInvalid?.(row.key);
			continue;
		}
		values[row.key] = checked.data;
	}
	return result;
}

const DAY_MS = 24 * 60 * 60 * 1_000;

type UpdateResult = { ok: true; changed: string[] } | { ok: false; error: 'retry_delay_order' };

/**
 * 設定を変更する。項目ごとの検証は API の Zod スキーマで済んでいる前提で、
 * 項目どうしの整合（リトライの待機時間の大小）をここで確かめる
 */
export function updateSettings(
	deps: ServiceDeps,
	patch: UpdateSettingsRequest,
	current: Settings,
): UpdateResult {
	const merged = { ...current, ...patch };
	if (merged.retry_max_delay < merged.retry_initial_delay) {
		return { ok: false, error: 'retry_delay_order' };
	}
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	const changed = Object.keys(patch).filter(
		(key) => isEditableKey(key) && current[key] !== patch[key],
	);
	if (changed.length === 0) return { ok: true, changed };
	deps.db.transaction((tx) => {
		for (const key of changed) {
			const next = patch[key as EditableKey];
			if (next === DEFAULT_SETTINGS[key as EditableKey]) {
				tx.delete(settings).where(eq(settings.key, key)).run();
				continue;
			}
			const value = JSON.stringify(next);
			tx.insert(settings)
				.values({ key, value, updatedAt: now })
				.onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } })
				.run();
		}
		if (changed.includes('session_expiration')) {
			// 有効期間を短くしたら、既存のセッションの期限も作成日時＋新しい期間まで切り詰めて保存する。
			// 判定のたびに設定だけで比べると、後で期間を長く戻したときに失効したセッションが復活するため（#121）。
			// 長くした場合は、作成時の期限を延ばさない
			const ttlMs = merged.session_expiration * DAY_MS;
			tx.update(sessions)
				.set({ expiresAt: sql`${sessions.createdAt} + ${ttlMs}` })
				.where(sql`${sessions.expiresAt} > ${sessions.createdAt} + ${ttlMs}`)
				.run();
		}
		tx.insert(events)
			.values({
				id: newId(),
				eventType: 'settings.updated',
				severity: 'info',
				payload: JSON.stringify({ keys: changed }),
				createdAt: now,
			})
			.run();
	});
	return { ok: true, changed };
}

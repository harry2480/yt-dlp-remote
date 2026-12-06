import { randomUUID } from 'node:crypto';
import {
	type ChannelResponse,
	type CreateChannelRequest,
	channelPageUrl,
	type UpdateChannelRequest,
} from '@app/shared';
import { asc, eq, sql } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { channels, events } from '../database/schema';

/**
 * 監視するチャンネルの登録・管理（要件定義 FR-014、§9.10）。
 * 監視と自動録画は別の処理で行う。ここではチャンネル ID を検証済みの値として保存するだけで、外部へは問い合わせない（§15.6）
 */

type ServiceDeps = {
	db: AppDatabase;
	now?: () => Date;
	newId?: () => string;
};

type ChannelRow = typeof channels.$inferSelect;

export type ChannelError = { code: 'conflict'; channelId: string } | { code: 'not_found' };

type Result<T> = ({ ok: true } & T) | { ok: false; error: ChannelError };

/** 保存した JSON 配列を読む。壊れていれば空とみなす（CHECK 制約で JSON であることは保証している） */
export function parseKeywords(value: string): string[] {
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
	} catch {
		return [];
	}
}

export function toChannelResponse(row: ChannelRow): ChannelResponse {
	return {
		id: row.id,
		youtubeChannelId: row.youtubeChannelId,
		name: row.name,
		url: channelPageUrl(row.youtubeChannelId),
		enabled: row.enabled,
		quality: row.quality,
		includeKeywords: parseKeywords(row.includeKeywords),
		excludeKeywords: parseKeywords(row.excludeKeywords),
		lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
		lastError: row.lastError,
		consecutiveErrors: row.consecutiveErrors,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

function recordEvent(
	db: Pick<AppDatabase, 'insert'>,
	newId: () => string,
	eventType: string,
	payload: unknown,
	now: Date,
) {
	db.insert(events)
		.values({
			id: newId(),
			eventType,
			severity: 'info',
			payload: JSON.stringify(payload),
			createdAt: now,
		})
		.run();
}

function findByYouTubeId(
	db: Pick<AppDatabase, 'select'>,
	youtubeChannelId: string,
): ChannelRow | undefined {
	return db.select().from(channels).where(eq(channels.youtubeChannelId, youtubeChannelId)).get();
}

/** チャンネル一覧（登録した順。同じ時刻に登録したものは挿入順の rowid で並べる。id は UUID なので順序にならない） */
export function listChannels(deps: ServiceDeps): ChannelRow[] {
	return deps.db.select().from(channels).orderBy(asc(channels.createdAt), asc(sql`rowid`)).all();
}

export function getChannel(deps: ServiceDeps, id: string): ChannelRow | undefined {
	return deps.db.select().from(channels).where(eq(channels.id, id)).get();
}

/** チャンネルを登録する。同じチャンネル ID が登録済みなら conflict（§9.10 の一意制約） */
export function createChannel(
	deps: ServiceDeps,
	input: CreateChannelRequest,
): Result<{ channel: ChannelRow }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): Result<{ channel: ChannelRow }> => {
		const existing = findByYouTubeId(tx, input.youtubeChannelId);
		if (existing) return { ok: false, error: { code: 'conflict', channelId: existing.id } };
		const row: ChannelRow = {
			id: newId(),
			youtubeChannelId: input.youtubeChannelId,
			name: input.name,
			enabled: input.enabled,
			quality: input.quality,
			includeKeywords: JSON.stringify(input.includeKeywords),
			excludeKeywords: JSON.stringify(input.excludeKeywords),
			lastCheckedAt: null,
			lastError: null,
			consecutiveErrors: 0,
			createdAt: now,
			updatedAt: now,
		};
		tx.insert(channels).values(row).run();
		recordEvent(
			tx,
			newId,
			'channel.created',
			{ channelId: row.id, youtubeChannelId: row.youtubeChannelId },
			now,
		);
		return { ok: true, channel: row };
	});
}

/**
 * チャンネルの設定（名前・有効/無効・画質・キーワード）を変更する。
 * 同じ内容を再送しても設定値は変わらない（updatedAt とイベントは記録する）。監視の状態（最終確認日時・連続エラー数）は変えない
 */
export function updateChannel(
	deps: ServiceDeps,
	id: string,
	patch: UpdateChannelRequest,
): Result<{ channel: ChannelRow }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): Result<{ channel: ChannelRow }> => {
		const current = tx.select().from(channels).where(eq(channels.id, id)).get();
		if (!current) return { ok: false, error: { code: 'not_found' } };
		const changes: Partial<ChannelRow> = {
			...(patch.name !== undefined ? { name: patch.name } : {}),
			...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
			...(patch.quality !== undefined ? { quality: patch.quality } : {}),
			...(patch.includeKeywords !== undefined
				? { includeKeywords: JSON.stringify(patch.includeKeywords) }
				: {}),
			...(patch.excludeKeywords !== undefined
				? { excludeKeywords: JSON.stringify(patch.excludeKeywords) }
				: {}),
			updatedAt: now,
		};
		tx.update(channels).set(changes).where(eq(channels.id, id)).run();
		recordEvent(tx, newId, 'channel.updated', { channelId: id, fields: Object.keys(patch) }, now);
		return { ok: true, channel: { ...current, ...changes } };
	});
}

/** 監視する（有効な）チャンネル。確認の古い順（未確認を先に）に並べる */
export function listEnabledChannels(deps: ServiceDeps): ChannelRow[] {
	return deps.db
		.select()
		.from(channels)
		.where(eq(channels.enabled, true))
		.orderBy(
			sql`${channels.lastCheckedAt} is not null`,
			asc(channels.lastCheckedAt),
			asc(sql`rowid`),
		)
		.all();
}

/**
 * 監視の結果を記録する（FR-014、§9.10）。成功なら連続エラー数を 0 に戻し、失敗なら 1 増やす。
 * 設定の変更ではないため updatedAt は変えない。確認の間に削除されたチャンネルは何もしない（false を返す）
 */
export function recordChannelCheck(
	deps: ServiceDeps,
	id: string,
	result: { ok: true } | { ok: false; error: string },
): boolean {
	const now = (deps.now ?? (() => new Date()))();
	const changes = result.ok
		? { lastCheckedAt: now, lastError: null, consecutiveErrors: 0 }
		: {
				lastCheckedAt: now,
				lastError: result.error,
				consecutiveErrors: sql`${channels.consecutiveErrors} + 1`,
			};
	return deps.db.update(channels).set(changes).where(eq(channels.id, id)).run().changes === 1;
}

/** チャンネルを削除する。録画済みのファイルや履歴には影響しない（自動録画の channel_id は NULL になる） */
export function deleteChannel(deps: ServiceDeps, id: string): Result<{ channel: ChannelRow }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): Result<{ channel: ChannelRow }> => {
		const current = tx.select().from(channels).where(eq(channels.id, id)).get();
		if (!current) return { ok: false, error: { code: 'not_found' } };
		tx.delete(channels).where(eq(channels.id, id)).run();
		recordEvent(
			tx,
			newId,
			'channel.deleted',
			{ channelId: id, youtubeChannelId: current.youtubeChannelId },
			now,
		);
		return { ok: true, channel: current };
	});
}

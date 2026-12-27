import { randomBytes, randomUUID } from 'node:crypto';
import {
	API_TOKEN_SCOPES,
	type ApiTokenResponse,
	type ApiTokenScope,
	type CreateApiTokenResponse,
} from '@app/shared';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { apiTokens } from '../database/schema';
import { hashToken } from './session';

/**
 * API トークン（要件定義 §15.3、§9.7）。
 * - 暗号学的に安全な乱数（256 ビット）で作り、DB には SHA-256 のハッシュだけを保存する
 * - 平文は発行時に一度だけ返す
 * - スコープ・有効期限・個別の失効・最終利用日時を持つ
 */

/** 平文のトークンの接頭辞。漏洩したときに検出・マスキングしやすくする */
const API_TOKEN_PREFIX = 'livekeeper_';
/** 接頭辞を除いた部分（32 バイトの base64url） */
const API_TOKEN_PATTERN = /^livekeeper_[A-Za-z0-9_-]{43}$/;

/** 最終利用日時の更新を間引く間隔 */
const LAST_USED_UPDATE_INTERVAL_MS = 60 * 1_000;

const DAY_MS = 24 * 60 * 60 * 1_000;

type ApiTokenRow = typeof apiTokens.$inferSelect;

/** 保存されたスコープを読む。知らない値は捨てる（権限を広げない側に倒す） */
function parseScopes(value: string): ApiTokenScope[] {
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((scope): scope is ApiTokenScope =>
			(API_TOKEN_SCOPES as readonly unknown[]).includes(scope),
		);
	} catch {
		return [];
	}
}

function toResponse(row: ApiTokenRow): ApiTokenResponse {
	return {
		id: row.id,
		name: row.name,
		scopes: parseScopes(row.scopes),
		createdAt: row.createdAt.toISOString(),
		lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
		// 発行時に必ず有効期限を付ける（無期限のトークンは作らない）
		expiresAt: (row.expiresAt ?? row.createdAt).toISOString(),
		revokedAt: row.revokedAt?.toISOString() ?? null,
	};
}

export function createApiToken(
	db: AppDatabase,
	input: { name: string; scopes: ApiTokenScope[]; expiresInDays: number },
	now = new Date(),
): CreateApiTokenResponse {
	const token = `${API_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
	const row: ApiTokenRow = {
		id: randomUUID(),
		name: input.name,
		tokenHash: hashToken(token),
		scopes: JSON.stringify([...new Set(input.scopes)]),
		createdAt: now,
		lastUsedAt: null,
		expiresAt: new Date(now.getTime() + input.expiresInDays * DAY_MS),
		revokedAt: null,
	};
	db.insert(apiTokens).values(row).run();
	return { ...toResponse(row), token };
}

/** 発行済みのトークンの一覧（新しい順）。失効・期限切れのものも含める */
export function listApiTokens(db: AppDatabase): ApiTokenResponse[] {
	return db.select().from(apiTokens).orderBy(desc(apiTokens.createdAt)).all().map(toResponse);
}

/** 失効させる。対象が無ければ null。既に失効していればそのまま返す（冪等） */
export function revokeApiToken(
	db: AppDatabase,
	id: string,
	now = new Date(),
): ApiTokenResponse | null {
	db.update(apiTokens)
		.set({ revokedAt: now })
		.where(and(eq(apiTokens.id, id), isNull(apiTokens.revokedAt)))
		.run();
	const row = db.select().from(apiTokens).where(eq(apiTokens.id, id)).get();
	return row ? toResponse(row) : null;
}

/** 有効なトークンを探し、最終利用日時を記録する。形式違い・失効・期限切れは null */
export function findValidApiToken(
	db: AppDatabase,
	token: string,
	now = new Date(),
): { id: string; scopes: ApiTokenScope[] } | null {
	if (!API_TOKEN_PATTERN.test(token)) return null;
	const row = db
		.select()
		.from(apiTokens)
		.where(
			and(
				eq(apiTokens.tokenHash, hashToken(token)),
				isNull(apiTokens.revokedAt),
				gt(apiTokens.expiresAt, now),
			),
		)
		.get();
	if (!row) return null;
	if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= LAST_USED_UPDATE_INTERVAL_MS) {
		db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, row.id)).run();
	}
	return { id: row.id, scopes: parseScopes(row.scopes) };
}

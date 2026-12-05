import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, gt, isNotNull, isNull, lte, or } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { sessions } from '../database/schema';

/**
 * Cookie 認証のセッション（要件定義 §15.2、§9.6）。
 * トークンは暗号学的に安全な乱数で作り、DB にはハッシュだけを保存する。
 */

/** セッション Cookie の名前。__Host- 接頭辞で Secure・Path=/・Domain なしを強制する */
export const SESSION_COOKIE_NAME = 'ytlr_session';

/** session_expiration（既定 30 日、§19） */
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

/** 最終利用日時の更新を間引く間隔 */
const LAST_USED_UPDATE_INTERVAL_MS = 60 * 1_000;

export function hashToken(token: string): string {
	return createHash('sha256').update(token).digest('hex');
}

export function createSession(db: AppDatabase, now = new Date(), ttlMs = DEFAULT_SESSION_TTL_MS) {
	const token = randomBytes(32).toString('base64url');
	const expiresAt = new Date(now.getTime() + ttlMs);
	// 期限切れ・失効済みのセッションは使われないので、ログインのたびに片付ける
	db.delete(sessions)
		.where(or(lte(sessions.expiresAt, now), isNotNull(sessions.revokedAt)))
		.run();
	db.insert(sessions)
		.values({
			id: randomUUID(),
			tokenHash: hashToken(token),
			createdAt: now,
			expiresAt,
			lastUsedAt: now,
		})
		.run();
	return { token, expiresAt };
}

/** 有効なセッションを探す。期限切れ・失効済みは null */
export function findValidSession(db: AppDatabase, token: string, now = new Date()) {
	const session = db
		.select()
		.from(sessions)
		.where(
			and(
				eq(sessions.tokenHash, hashToken(token)),
				isNull(sessions.revokedAt),
				gt(sessions.expiresAt, now),
			),
		)
		.get();
	if (!session) return null;
	if (
		!session.lastUsedAt ||
		now.getTime() - session.lastUsedAt.getTime() >= LAST_USED_UPDATE_INTERVAL_MS
	) {
		db.update(sessions).set({ lastUsedAt: now }).where(eq(sessions.id, session.id)).run();
	}
	return session;
}

export function revokeSession(db: AppDatabase, token: string, now = new Date()): void {
	db.update(sessions)
		.set({ revokedAt: now })
		.where(and(eq(sessions.tokenHash, hashToken(token)), isNull(sessions.revokedAt)))
		.run();
}

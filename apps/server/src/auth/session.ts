import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, eq, gt, isNotNull, isNull, lte, or } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { sessions } from '../database/schema';
import { readSettings } from '../services/settings-service';

/**
 * Cookie 認証のセッション（要件定義 §15.2、§9.6）。
 * トークンは暗号学的に安全な乱数で作り、DB にはハッシュだけを保存する。
 */

/** セッション Cookie の名前。__Host- 接頭辞で Secure・Path=/・Domain なしを強制する */
export const SESSION_COOKIE_NAME = 'livekeeper_session';

const DAY_MS = 24 * 60 * 60 * 1_000;

/** 最終利用日時の更新を間引く間隔 */
const LAST_USED_UPDATE_INTERVAL_MS = 60 * 1_000;

export function hashToken(token: string): string {
	return createHash('sha256').update(token).digest('hex');
}

/**
 * 設定「ログインの有効期間」（session_expiration、既定 30 日、§19）をミリ秒で返す。
 * 画面で変えた値を再起動なしで効かせるため、使うたびに DB から読む
 */
function sessionTtlMs(db: AppDatabase): number {
	return readSettings({ db }).session_expiration * DAY_MS;
}

/** 現在の有効期間で数えた期限。作成時の期限と、作成日時＋現在の有効期間の早い方 */
function effectiveExpiresAt(session: { createdAt: Date; expiresAt: Date }, ttlMs: number): Date {
	return new Date(Math.min(session.expiresAt.getTime(), session.createdAt.getTime() + ttlMs));
}

export function createSession(db: AppDatabase, now = new Date(), ttlMs = sessionTtlMs(db)) {
	const token = randomBytes(32).toString('base64url');
	const expiresAt = new Date(now.getTime() + ttlMs);
	// 期限切れ・失効済みのセッションは使われないので、ログインのたびに片付ける。
	// 有効期間を短くした後は、作成日時から数えて期間を過ぎたものも期限切れとみなす
	const createdBefore = new Date(now.getTime() - ttlMs);
	db.delete(sessions)
		.where(
			or(
				lte(sessions.expiresAt, now),
				lte(sessions.createdAt, createdBefore),
				isNotNull(sessions.revokedAt),
			),
		)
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

/**
 * 有効なセッションを探す。期限切れ・失効済みは null。
 * 有効期間を短くした場合は、既存のセッションも作成日時＋現在の有効期間で失効させる（#121）。
 * 長くしても、作成時の期限は延ばさない（Cookie の期限も作成時のまま）。
 * 返す expiresAt は、現在の有効期間で数えた期限
 */
export function findValidSession(
	db: AppDatabase,
	token: string,
	now = new Date(),
	ttlMs = sessionTtlMs(db),
) {
	const found = db
		.select()
		.from(sessions)
		.where(
			and(
				eq(sessions.tokenHash, hashToken(token)),
				isNull(sessions.revokedAt),
				gt(sessions.expiresAt, now),
				gt(sessions.createdAt, new Date(now.getTime() - ttlMs)),
			),
		)
		.get();
	if (!found) return null;
	const session = { ...found, expiresAt: effectiveExpiresAt(found, ttlMs) };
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

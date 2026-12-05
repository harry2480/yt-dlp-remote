import { eq, isNull } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { apiTokens, sessions, settings } from '../database/schema';
import { checkPasswordPolicy, hashPassword, type PasswordPolicyError } from './password';

/**
 * 単一の管理者認証情報（要件定義 §15.2）。
 * パスワードは Argon2id のハッシュだけを settings に保存する。初期値は持たない。
 */

const ADMIN_PASSWORD_HASH_KEY = 'auth.admin_password_hash';

export function getAdminPasswordHash(db: AppDatabase): string | null {
	const row = db.select().from(settings).where(eq(settings.key, ADMIN_PASSWORD_HASH_KEY)).get();
	return row?.value ?? null;
}

type SetResult = { ok: true } | { ok: false; error: PasswordPolicyError };

/**
 * 管理者パスワードを登録・変更する。変更時は既存のセッションと API トークンをすべて失効させる
 * （セッションを奪われた間に発行されたトークンを残さない）
 */
export async function setAdminPassword(
	db: AppDatabase,
	password: string,
	now = new Date(),
): Promise<SetResult> {
	const policyError = checkPasswordPolicy(password);
	if (policyError) {
		return { ok: false, error: policyError };
	}
	const passwordHash = await hashPassword(password);
	db.transaction((tx) => {
		tx.insert(settings)
			.values({ key: ADMIN_PASSWORD_HASH_KEY, value: passwordHash, updatedAt: now })
			.onConflictDoUpdate({ target: settings.key, set: { value: passwordHash, updatedAt: now } })
			.run();
		tx.update(sessions).set({ revokedAt: now }).where(isNull(sessions.revokedAt)).run();
		tx.update(apiTokens).set({ revokedAt: now }).where(isNull(apiTokens.revokedAt)).run();
	});
	return { ok: true };
}

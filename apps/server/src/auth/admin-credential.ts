import { and, eq, isNull, ne } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { apiTokens, sessions, settings } from '../database/schema';
import { checkPasswordPolicy, hashPassword, type PasswordPolicyError } from './password';
import { clearRecoveryCode } from './recovery-code';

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
 * 管理者パスワードを登録・再設定する（Mac 上のコマンド）。既存のセッション・API トークン・復旧コードをすべて失効させる
 * （パスワードが漏れた場合の再設定にも使うため、セッションを奪われた間に発行されたトークンや復旧コードも残さない）
 */
export function setAdminPassword(
	db: AppDatabase,
	password: string,
	now = new Date(),
): Promise<SetResult> {
	return storeAdminPassword(db, password, now, { revokeApiTokens: true, clearRecoveryCode: true });
}

/**
 * 復旧コードでパスワードを再設定する（§15.2）。復旧コードの照合は呼び出し側で済ませる。
 * すべてのセッションを失効させ、使った復旧コードを使えなくする。API トークンは失効させない
 */
export function resetAdminPasswordWithRecoveryCode(
	db: AppDatabase,
	password: string,
	now = new Date(),
): Promise<SetResult> {
	return storeAdminPassword(db, password, now, { revokeApiTokens: false, clearRecoveryCode: true });
}

/**
 * ログイン中の画面からパスワードを変更する（§15.2）。現在のパスワードの照合は呼び出し側で済ませる。
 * 変更した端末のセッション（keepSessionId）以外を失効させる。API トークンは失効させない（利用者の選択）
 */
export function changeAdminPassword(
	db: AppDatabase,
	password: string,
	keepSessionId: string,
	now = new Date(),
): Promise<SetResult> {
	return storeAdminPassword(db, password, now, {
		revokeApiTokens: false,
		clearRecoveryCode: false,
		keepSessionId,
	});
}

async function storeAdminPassword(
	db: AppDatabase,
	password: string,
	now: Date,
	options: { revokeApiTokens: boolean; clearRecoveryCode: boolean; keepSessionId?: string },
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
		tx.update(sessions)
			.set({ revokedAt: now })
			.where(
				options.keepSessionId === undefined
					? isNull(sessions.revokedAt)
					: and(isNull(sessions.revokedAt), ne(sessions.id, options.keepSessionId)),
			)
			.run();
		if (options.revokeApiTokens) {
			tx.update(apiTokens).set({ revokedAt: now }).where(isNull(apiTokens.revokedAt)).run();
		}
		if (options.clearRecoveryCode) clearRecoveryCode(tx);
	});
	return { ok: true };
}

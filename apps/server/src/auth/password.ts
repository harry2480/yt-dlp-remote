import { hash, verify } from '@node-rs/argon2';

/**
 * 管理者パスワードのハッシュ化（要件定義 §15.2）。Argon2id を使う。
 * パラメーターは OWASP Password Storage Cheat Sheet の推奨値（m=19 MiB, t=2, p=1）。
 */

const HASH_OPTIONS = {
	// Algorithm.Argon2id（const enum のため値で指定する）
	algorithm: 2,
	memoryCost: 19_456,
	timeCost: 2,
	parallelism: 1,
} as const;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

export type PasswordPolicyError = 'too_short' | 'too_long';

export function checkPasswordPolicy(password: string): PasswordPolicyError | null {
	const length = [...password].length;
	if (length < PASSWORD_MIN_LENGTH) return 'too_short';
	if (length > PASSWORD_MAX_LENGTH) return 'too_long';
	return null;
}

export function hashPassword(password: string): Promise<string> {
	return hash(password, HASH_OPTIONS);
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
	try {
		return await verify(passwordHash, password);
	} catch {
		return false;
	}
}

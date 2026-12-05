import { describe, expect, it } from 'vitest';
import { checkPasswordPolicy, hashPassword, verifyPassword } from './password';

describe('password', () => {
	it('Argon2id でハッシュ化し、照合できる', async () => {
		const password = `pw-${crypto.randomUUID()}`;
		const hashed = await hashPassword(password);
		expect(hashed).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
		expect(await verifyPassword(hashed, password)).toBe('match');
		expect(await verifyPassword(hashed, `${password}x`)).toBe('mismatch');
	});

	it('NFC と NFD の違いを同じパスワードとして扱う', async () => {
		const hashed = await hashPassword('がぎぐげご-password');
		expect(await verifyPassword(hashed, 'がぎぐげご-password'.normalize('NFD'))).toBe('match');
	});

	it('壊れたハッシュでは例外にせず error を返す', async () => {
		expect(await verifyPassword('not-a-hash', 'x')).toBe('error');
	});

	it('長さの方針を確認する', () => {
		expect(checkPasswordPolicy('a'.repeat(11))).toBe('too_short');
		expect(checkPasswordPolicy('a'.repeat(12))).toBeNull();
		expect(checkPasswordPolicy('あ'.repeat(12))).toBeNull();
		expect(checkPasswordPolicy('a'.repeat(257))).toBe('too_long');
	});
});

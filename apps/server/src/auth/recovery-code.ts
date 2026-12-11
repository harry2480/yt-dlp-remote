import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { settings } from '../database/schema';

/**
 * パスワードを忘れたときの復旧コード（要件定義 §15.2）。
 * 120 ビットの乱数を Base32 の 24 文字（4 文字ずつハイフン区切り）で表す。DB には SHA-256 のハッシュだけを保存する。
 * 十分な長さの乱数なので、パスワードと違い低速なハッシュは使わない（API トークンと同じ扱い）
 */

const RECOVERY_CODE_HASH_KEY = 'auth.recovery_code_hash';
const RECOVERY_CODE_ISSUED_AT_KEY = 'auth.recovery_code_issued_at';
const RECOVERY_CODE_BYTES = 15;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

type Db = Pick<AppDatabase, 'select' | 'insert' | 'delete'>;

function toBase32(bytes: Buffer): string {
	let bits = 0;
	let value = 0;
	let output = '';
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
	return output;
}

/** 入力の揺れ（小文字、ハイフン・空白の有無）を吸収する */
export function normalizeRecoveryCode(input: string): string {
	return input.toUpperCase().replace(/[\s-]/g, '');
}

function hashRecoveryCode(code: string): Buffer {
	return createHash('sha256').update(normalizeRecoveryCode(code), 'utf8').digest();
}

function readSetting(db: Db, key: string): string | null {
	return db.select().from(settings).where(eq(settings.key, key)).get()?.value ?? null;
}

function writeSetting(db: Db, key: string, value: string, now: Date): void {
	db.insert(settings)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } })
		.run();
}

/** 復旧コードを発行する。前のコードは使えなくなる。平文はこの戻り値でだけ返す */
export function issueRecoveryCode(db: AppDatabase, now = new Date()) {
	const raw = toBase32(randomBytes(RECOVERY_CODE_BYTES));
	const code = raw.match(/.{4}/g)?.join('-') ?? raw;
	db.transaction((tx) => {
		writeSetting(tx, RECOVERY_CODE_HASH_KEY, hashRecoveryCode(code).toString('hex'), now);
		writeSetting(tx, RECOVERY_CODE_ISSUED_AT_KEY, now.toISOString(), now);
	});
	return { code, issuedAt: now };
}

/** 発行済みなら発行日時、未発行なら null */
export function getRecoveryCodeIssuedAt(db: AppDatabase): Date | null {
	if (readSetting(db, RECOVERY_CODE_HASH_KEY) === null) return null;
	const issuedAt = readSetting(db, RECOVERY_CODE_ISSUED_AT_KEY);
	return issuedAt === null ? null : new Date(issuedAt);
}

/** 入力が発行済みの復旧コードと一致するか。未発行なら常に false */
export function matchesRecoveryCode(db: AppDatabase, input: string): boolean {
	const stored = readSetting(db, RECOVERY_CODE_HASH_KEY);
	if (stored === null) return false;
	const expected = Buffer.from(stored, 'hex');
	const actual = hashRecoveryCode(input);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** 復旧コードを使えなくする（再設定に使ったとき、Mac 上のコマンドで再設定したとき） */
export function clearRecoveryCode(db: Db): void {
	db.delete(settings)
		.where(inArray(settings.key, [RECOVERY_CODE_HASH_KEY, RECOVERY_CODE_ISSUED_AT_KEY]))
		.run();
}

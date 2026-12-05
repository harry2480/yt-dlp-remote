import { execFile } from 'node:child_process';
import { inheritedEnv } from '../recording/engine';

/**
 * Discord Webhook URL の取り出し（要件定義 §15.8、docs/security.md §7）。
 * URL は macOS Keychain に置き、設定 DB には置かない。ここでは Keychain の識別子（サービス名・アカウント名）で参照する。
 * 取り出した値はログに出さない
 */

/** Keychain の項目の識別子 */
export const WEBHOOK_KEYCHAIN_ITEM = {
	service: 'com.local.youtube-live-recorder',
	account: 'discord-webhook-url',
} as const;

const SECURITY_PATH = '/usr/bin/security';

export type SecretReader = () => Promise<string | null>;

/** Keychain から読む。項目が無い・読めない場合は null（理由の詳細は返さない） */
export function createKeychainWebhookReader(
	item: { service: string; account: string } = WEBHOOK_KEYCHAIN_ITEM,
): SecretReader {
	return () =>
		new Promise((resolve) => {
			execFile(
				SECURITY_PATH,
				['find-generic-password', '-s', item.service, '-a', item.account, '-w'],
				{ env: inheritedEnv(), timeout: 5_000, shell: false },
				(error, stdout) => {
					const value = String(stdout).trim();
					resolve(error || value === '' ? null : value);
				},
			);
		});
}

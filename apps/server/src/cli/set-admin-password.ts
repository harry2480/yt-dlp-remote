import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { setAdminPassword } from '../auth/admin-credential';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../auth/password';
import { resolveAppPaths } from '../config/paths';
import { runMigrationsWithBackup } from '../database/backup';
import { openDatabase } from '../database/client';
import { exitIfRoot } from '../system/root-guard';

/**
 * 初回管理者パスワードの登録・変更（要件定義 §15.2、§22.1）。Mac 上でのみ実行するローカルコマンド。
 * パスワードはシェル履歴やプロセス一覧に残らないよう、引数ではなく入力から受け取る。
 *
 *   pnpm --filter server admin:set-password                  # 対話入力（エコーしない）
 *   printf '%s' "$PASSWORD" | pnpm --filter server admin:set-password --stdin
 */

async function readHidden(prompt: string): Promise<string> {
	let muted = false;
	const output = new Writable({
		write(chunk, _encoding, callback) {
			if (!muted) process.stdout.write(chunk);
			callback();
		},
	});
	const rl = createInterface({ input: process.stdin, output, terminal: true });
	// Ctrl+C で入力を中断したら、何も保存せずに終了する
	rl.on('SIGINT', () => {
		rl.close();
		process.stdout.write('\n中断しました。\n');
		process.exit(130);
	});
	return new Promise((resolve) => {
		rl.question(prompt, (answer) => {
			rl.close();
			process.stdout.write('\n');
			resolve(answer);
		});
		muted = true;
	});
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks)
		.toString('utf8')
		.replace(/\r?\n$/, '');
}

async function main(): Promise<number> {
	let password: string;
	if (process.argv.includes('--stdin')) {
		password = await readStdin();
	} else {
		if (!process.stdin.isTTY) {
			process.stderr.write('端末から実行するか、--stdin でパスワードを渡してください。\n');
			return 2;
		}
		password = await readHidden(
			`新しい管理者パスワード（${PASSWORD_MIN_LENGTH}〜${PASSWORD_MAX_LENGTH} 文字）: `,
		);
		const confirmation = await readHidden('確認のためもう一度入力: ');
		if (password !== confirmation) {
			process.stderr.write('入力が一致しません。\n');
			return 1;
		}
	}

	const paths = resolveAppPaths();
	// パスワードのハッシュを含むため、所有者だけが読めるようにする
	mkdirSync(path.dirname(paths.databaseFile), { recursive: true, mode: 0o700 });
	const handle = openDatabase(paths.databaseFile);
	chmodSync(paths.databaseFile, 0o600);
	try {
		await runMigrationsWithBackup(handle, paths.backupsDirectory);
		const result = await setAdminPassword(handle.db, password);
		if (!result.ok) {
			process.stderr.write(
				result.error === 'too_short'
					? `パスワードは ${PASSWORD_MIN_LENGTH} 文字以上にしてください。\n`
					: `パスワードは ${PASSWORD_MAX_LENGTH} 文字以下にしてください。\n`,
			);
			return 1;
		}
	} finally {
		handle.close();
	}
	process.stdout.write('管理者パスワードを登録しました。既存のセッションはすべて失効しました。\n');
	return 0;
}

// root では実行しない（§15.9）。DB を root の所有にしない
exitIfRoot();
process.exitCode = await main();

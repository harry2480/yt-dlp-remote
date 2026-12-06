import { describe, expect, it } from 'vitest';
import { REDACTED } from './logging/mask';
import { describeServer, formatErrorForStderr } from './main';

describe('describeServer', () => {
	it('shared パッケージの API パスを参照できる', () => {
		expect(describeServer().apiBasePath).toBe('/api/v1');
	});
});

describe('formatErrorForStderr', () => {
	it('標準エラー出力に書くエラーの機密情報をマスクし、メッセージとスタックは残す', () => {
		const webhook = 'https://discord.com/api/v10/webhooks/123/SECRETTOKEN';
		const error = new Error(`送信に失敗しました: ${webhook}`, {
			cause: new Error('Authorization: Bearer abcDEF123456'),
		});
		const output = formatErrorForStderr(error);
		expect(output).not.toContain('SECRETTOKEN');
		expect(output).not.toContain('abcDEF123456');
		expect(output).toContain(REDACTED);
		expect(output).toContain('送信に失敗しました');
		expect(output).toContain('main.test.ts');
	});

	it('Error のプロパティは、キー名でもマスクする', () => {
		const error = Object.assign(new Error('boom'), {
			password: 'hunter2',
			apiKey: 'k3y',
			token: 'abcdef',
			secret: 's3',
		});
		const output = formatErrorForStderr(error);
		for (const secret of ['hunter2', 'k3y', 'abcdef', 's3']) {
			expect(output).not.toContain(secret);
		}
		expect(output).toContain('boom');
		expect(output).toContain(REDACTED);
	});

	it('Error 以外の値もマスクする', () => {
		expect(formatErrorForStderr('token=abc123')).not.toContain('abc123');
	});
});

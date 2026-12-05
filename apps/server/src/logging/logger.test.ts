import { describe, expect, it } from 'vitest';
import { categoryLogger, createLogger, LOG_CATEGORIES, withContext } from './logger';
import { REDACTED } from './mask';
import { createMemoryStream } from './test-stream';

describe('createLogger', () => {
	it('タイムスタンプ・レベル・関連 ID・エラーコードを含む JSON を出力する', () => {
		const { stream, lines } = createMemoryStream();
		const root = createLogger({ destination: stream });
		const logger = categoryLogger(root, 'recording', {
			requestId: 'req-1',
			recordingId: 'rec-1',
			scheduleId: 'sch-1',
		});
		logger.error({ errorCode: 'PROCESS_EXITED' }, '録画プロセスが終了しました');

		const [line] = lines();
		expect(line).toMatchObject({
			level: 'error',
			category: 'recording',
			requestId: 'req-1',
			recordingId: 'rec-1',
			scheduleId: 'sch-1',
			errorCode: 'PROCESS_EXITED',
			msg: '録画プロセスが終了しました',
		});
		expect(line?.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
	});

	it.each(LOG_CATEGORIES)('分類 %s を区別して出力できる', (category) => {
		const { stream, lines } = createMemoryStream();
		categoryLogger(createLogger({ destination: stream }), category).info('x');
		expect(lines()[0]?.category).toBe(category);
	});

	it('機密情報をマスキングして出力する', () => {
		const { stream, lines } = createMemoryStream();
		const logger = createLogger({ destination: stream });
		logger.warn(
			{
				password: 'hunter2',
				sessionToken: 'sess-abc',
				apiToken: 'api-xyz',
				webhookUrl: 'https://discord.com/api/webhooks/1/abc',
				headers: { cookie: 'sid=secret', authorization: 'Bearer tkn' },
				err: new Error('failed: https://discord.com/api/webhooks/2/def'),
			},
			'Bearer leaked-token を受信',
		);
		const output = JSON.stringify(lines());
		for (const secret of [
			'hunter2',
			'sess-abc',
			'api-xyz',
			'webhooks/1/abc',
			'sid=secret',
			'tkn',
			'webhooks/2/def',
			'leaked-token',
		]) {
			expect(output).not.toContain(secret);
		}
		expect(lines()[0]).toMatchObject({
			password: REDACTED,
			sessionToken: REDACTED,
			headers: { cookie: REDACTED, authorization: REDACTED },
		});
	});

	it('子ロガーの固定値に含まれる機密情報もマスキングする', () => {
		const { stream, lines } = createMemoryStream();
		const logger = createLogger({ destination: stream }).child({ token: 'child-secret' });
		logger.info('x');
		expect(JSON.stringify(lines())).not.toContain('child-secret');
	});

	it('msg を省いた Error でもメッセージをマスキングし、型と原因を残す', () => {
		const { stream, lines } = createMemoryStream();
		const logger = createLogger({ destination: stream });
		const cause = new Error('cause https://discord.com/api/webhooks/3/CAUSESECRET');
		logger.error(new TypeError('E1 https://discord.com/api/webhooks/9/WHSECRET', { cause }));
		logger.info({ err: new TypeError('E2 Bearer abcdefgh12345') });
		const output = JSON.stringify(lines());
		expect(output).not.toContain('WHSECRET');
		expect(output).not.toContain('CAUSESECRET');
		expect(output).not.toContain('abcdefgh12345');
		expect(lines()[0]).toMatchObject({ err: { type: 'TypeError' } });
		expect(JSON.stringify(lines()[0])).toContain('cause');
	});

	it('子ロガーの入れ子・大文字・URL 値の固定値もマスキングする', () => {
		const { stream, lines } = createMemoryStream();
		createLogger({ destination: stream })
			.child({
				headers: { cookie: 'CHILDNESTED' },
				Authorization: 'Bearer CHILDAUTH',
				discordWebhookUrl: 'CHILDWEBHOOK',
				url: 'https://discord.com/api/webhooks/1/CHILDURL',
			})
			.info('x');
		const output = JSON.stringify(lines());
		for (const secret of ['CHILDNESTED', 'CHILDAUTH', 'CHILDWEBHOOK', 'CHILDURL']) {
			expect(output).not.toContain(secret);
		}
	});

	it('書式引数で渡した値もマスキングする', () => {
		const { stream, lines } = createMemoryStream();
		const logger = createLogger({ destination: stream });
		logger.info('%s', new Error('E https://discord.com/api/webhooks/2/FMTSECRET'));
		logger.info('%o', { headers: { cookie: 'FMTCOOKIE' } });
		const output = JSON.stringify(lines());
		expect(output).not.toContain('FMTSECRET');
		expect(output).not.toContain('FMTCOOKIE');
	});

	it('withContext で関連 ID を追加できる', () => {
		const { stream, lines } = createMemoryStream();
		withContext(createLogger({ destination: stream }), { scheduleId: 'sch-9' }).info('x');
		expect(lines()[0]?.scheduleId).toBe('sch-9');
	});
});

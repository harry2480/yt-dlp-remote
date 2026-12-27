import { describe, expect, it } from 'vitest';
import { createLogger } from '../logging/logger';
import { createMemoryStream } from '../logging/test-stream';
import { warnIfPublicOriginMissing } from './origin-check';

describe('warnIfPublicOriginMissing', () => {
	it('公開オリジンが未設定なら、security カテゴリで警告を残す', () => {
		const { stream, lines } = createMemoryStream();
		expect(warnIfPublicOriginMissing(createLogger({ destination: stream }), [])).toBe(true);
		expect(lines()).toEqual([
			expect.objectContaining({
				level: 'warn',
				category: 'security',
				errorCode: 'PUBLIC_ORIGIN_NOT_SET',
				msg: expect.stringContaining('LIVEKEEPER_PUBLIC_ORIGIN'),
			}),
		]);
	});

	it('設定していれば何も残さない', () => {
		const { stream, lines } = createMemoryStream();
		expect(
			warnIfPublicOriginMissing(createLogger({ destination: stream }), [
				'https://mac.example.ts.net',
			]),
		).toBe(false);
		expect(lines()).toEqual([]);
	});
});

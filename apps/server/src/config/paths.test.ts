import { describe, expect, it } from 'vitest';
import { resolveAppPaths } from './paths';

describe('resolveAppPaths', () => {
	it('既定は ~/Library/Application Support/LiveKeeper', () => {
		expect(resolveAppPaths({}, '/Users/me').databaseFile).toBe(
			'/Users/me/Library/Application Support/LiveKeeper/database/app.sqlite',
		);
	});

	it('LIVEKEEPER_DATA_DIR で置き場所を変えられる', () => {
		expect(resolveAppPaths({ LIVEKEEPER_DATA_DIR: '/tmp/x' }, '/Users/me').databaseFile).toBe(
			'/tmp/x/database/app.sqlite',
		);
	});
});

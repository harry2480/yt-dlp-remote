import { describe, expect, it } from 'vitest';
import { describeServer } from './main';

describe('describeServer', () => {
	it('shared パッケージの API パスを参照できる', () => {
		expect(describeServer().apiBasePath).toBe('/api/v1');
	});
});

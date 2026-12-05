import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from './api';

describe('API_BASE_PATH', () => {
	it('バージョン付きの API パスである', () => {
		expect(API_BASE_PATH).toBe('/api/v1');
	});
});

import { describe, expect, it } from 'vitest';
import { requiredScope } from './authenticate';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('requiredScope', () => {
	it('API トークンで使える API だけにスコープを返す', () => {
		expect(requiredScope('POST', '/api/v1/recordings')).toBe('recordings:create');
		expect(requiredScope('GET', '/api/v1/recordings')).toBe('recordings:read');
		expect(requiredScope('HEAD', `/api/v1/recordings/${ID}`)).toBe('recordings:read');
		expect(requiredScope('POST', '/api/v1/schedules')).toBe('schedules:create');
		expect(requiredScope('GET', `/api/v1/schedules/${ID}`)).toBe('schedules:read');
	});

	it('それ以外の API は null（API トークンでは使えない）', () => {
		for (const [method, path] of [
			['POST', '/api/v1/recordings/abc/stop'],
			['GET', '/api/v1/recordings/abc/logs'],
			['DELETE', '/api/v1/recordings/abc'],
			['PATCH', '/api/v1/schedules/abc'],
			['GET', '/api/v1/auth/tokens'],
			['GET', '/api/v1/settings'],
			['GET', '/recordings'],
			['GET', '/api/v1/recordingsX'],
			['POST', '/api/v1/recordings/'],
			// ID の形式でない 1 段のパス（将来の API）は許可しない
			['GET', '/api/v1/recordings/export'],
			['GET', `/api/v1/schedules/${ID}/`],
		] as const) {
			expect(requiredScope(method, path)).toBeNull();
		}
	});
});

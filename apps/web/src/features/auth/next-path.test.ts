import { describe, expect, it } from 'vitest';
import { loginPath, safeNextPath } from './next-path';

describe('safeNextPath', () => {
	it('同じオリジンの画面のパスはそのまま返す', () => {
		expect(safeNextPath('/history?status=failed#top')).toBe('/history?status=failed#top');
		expect(safeNextPath('/schedules')).toBe('/schedules');
	});

	it('外部や API・ログイン画面への遷移はトップに置き換える', () => {
		for (const value of [
			null,
			undefined,
			'',
			'https://evil.example',
			'//evil.example',
			'/\\evil.example',
			'javascript:alert(1)',
			'history',
			'/login',
			'/login?next=/x',
			'/api/v1/auth/logout',
		]) {
			expect(safeNextPath(value), String(value)).toBe('/');
		}
	});
});

describe('loginPath', () => {
	it('元の画面を next に付ける。トップなら付けない', () => {
		expect(loginPath('/history?status=failed')).toBe('/login?next=%2Fhistory%3Fstatus%3Dfailed');
		expect(loginPath('/')).toBe('/login');
	});
});

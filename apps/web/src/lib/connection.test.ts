import { describe, expect, it } from 'vitest';
import { createConnectionStore } from './connection';

describe('createConnectionStore', () => {
	it('応答を受け取った日時を最終取得日時として残し、接続できなくなっても消さない', () => {
		let time = new Date('2026-12-05T12:00:00Z');
		const store = createConnectionStore(() => time);
		expect(store.getState()).toEqual({ reachable: true, lastReachedAt: null });

		store.markReachable();
		time = new Date('2026-12-05T12:05:00Z');
		store.markUnreachable();
		expect(store.getState()).toEqual({
			reachable: false,
			lastReachedAt: new Date('2026-12-05T12:00:00Z'),
		});

		store.markReachable();
		expect(store.getState()).toEqual({ reachable: true, lastReachedAt: time });
	});

	it('エラー応答では接続できたことだけを記録し、最終取得日時は変えない', () => {
		let time = new Date('2026-12-05T12:00:00Z');
		const store = createConnectionStore(() => time);
		store.markReachable();
		store.markUnreachable();
		time = new Date('2026-12-05T12:10:00Z');
		store.markReachable(false);
		expect(store.getState()).toEqual({
			reachable: true,
			lastReachedAt: new Date('2026-12-05T12:00:00Z'),
		});
	});

	it('状態が変わったときに購読者へ知らせる', () => {
		const store = createConnectionStore();
		let calls = 0;
		const unsubscribe = store.subscribe(() => {
			calls += 1;
		});
		store.markUnreachable();
		store.markUnreachable();
		expect(calls).toBe(1);
		unsubscribe();
		store.markReachable();
		expect(calls).toBe(1);
	});
});

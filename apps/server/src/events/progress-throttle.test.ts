import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgressThrottle } from './progress-throttle';

describe('createProgressThrottle', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function setup() {
		const emitted: [string, string][] = [];
		const throttle = createProgressThrottle({
			intervalMs: 1_000,
			emit: (id, message) => emitted.push([id, message]),
			now: () => Date.now(),
		});
		return { emitted, throttle };
	}

	it('最初の進捗はすぐに通知する', () => {
		const { emitted, throttle } = setup();
		throttle.push('a', '1%');
		expect(emitted).toEqual([['a', '1%']]);
	});

	it('1 秒以内の進捗は最新の 1 件だけを、間隔が空いた時点で通知する', () => {
		const { emitted, throttle } = setup();
		throttle.push('a', '1%');
		vi.advanceTimersByTime(100);
		throttle.push('a', '2%');
		throttle.push('a', '3%');
		vi.advanceTimersByTime(800);
		expect(emitted).toEqual([['a', '1%']]);
		vi.advanceTimersByTime(100);
		expect(emitted).toEqual([
			['a', '1%'],
			['a', '3%'],
		]);
	});

	it('大量の進捗が来ても、1 秒に 1 回を超えて通知しない', () => {
		const { emitted, throttle } = setup();
		for (let ms = 0; ms < 10_000; ms += 10) {
			throttle.push('a', `${ms}`);
			vi.advanceTimersByTime(10);
		}
		vi.advanceTimersByTime(1_000);
		expect(emitted.length).toBeLessThanOrEqual(11);
		expect(emitted.length).toBeGreaterThanOrEqual(10);
		// 通知の間隔は 1 秒以上空いている
		const times: number[] = [];
		const timed = createProgressThrottle({
			intervalMs: 1_000,
			emit: () => times.push(Date.now()),
			now: () => Date.now(),
		});
		for (let ms = 0; ms < 5_000; ms += 7) {
			timed.push('b', 'x');
			vi.advanceTimersByTime(7);
		}
		for (let i = 1; i < times.length; i += 1) {
			expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(1_000);
		}
	});

	it('録画ごとに独立して間引く', () => {
		const { emitted, throttle } = setup();
		throttle.push('a', 'a1');
		throttle.push('b', 'b1');
		expect(emitted).toEqual([
			['a', 'a1'],
			['b', 'b1'],
		]);
	});

	it('clear すると保持していた進捗を捨てる', () => {
		const { emitted, throttle } = setup();
		throttle.push('a', '1%');
		throttle.push('a', '2%');
		throttle.clear('a');
		vi.advanceTimersByTime(2_000);
		expect(emitted).toEqual([['a', '1%']]);
		expect(vi.getTimerCount()).toBe(0);
	});
});

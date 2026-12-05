import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { createPsProcessInspector, isSameProcess, parsePsStartTime } from './process-identity';

describe('parsePsStartTime', () => {
	it('ps の lstart をローカル時刻として解釈する', () => {
		expect(parsePsStartTime('Sat Dec  5 19:00:07 2026\n')).toEqual(new Date(2026, 11, 5, 19, 0, 7));
		expect(parsePsStartTime('Mon Jan 12 03:04:05 2027')).toEqual(new Date(2027, 0, 12, 3, 4, 5));
	});

	it('解釈できない出力は null', () => {
		expect(parsePsStartTime('')).toBeNull();
		expect(parsePsStartTime('garbage')).toBeNull();
		expect(parsePsStartTime('Sat Foo  5 19:00:07 2026')).toBeNull();
	});
});

describe('isSameProcess', () => {
	const recorded = new Date('2026-12-05T10:00:00.400Z');

	it('開始時刻が秒の精度で一致すれば同じプロセスとみなす', () => {
		expect(isSameProcess(recorded, new Date('2026-12-05T10:00:00.000Z'))).toBe(true);
	});

	it('開始時刻が違えば、PID が同じでも別のプロセスとみなす', () => {
		expect(isSameProcess(recorded, new Date('2026-12-05T10:00:05.000Z'))).toBe(false);
	});

	it('どちらかが不明なら一致とみなさない', () => {
		expect(isSameProcess(null, recorded)).toBe(false);
		expect(isSameProcess(recorded, null)).toBe(false);
	});
});

describe('createPsProcessInspector', () => {
	it('動いているプロセスの開始時刻を取得し、終了したプロセスは null を返す', async () => {
		const inspector = createPsProcessInspector();
		const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)']);
		try {
			const pid = child.pid ?? 0;
			const startedAt = await inspector.startTime(pid);
			expect(startedAt).toBeInstanceOf(Date);
			expect(Math.abs((startedAt?.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
		} finally {
			child.kill('SIGKILL');
			await new Promise((resolve) => child.once('exit', resolve));
		}
		expect(await inspector.startTime(child.pid ?? 0)).toBeNull();
		expect(await inspector.startTime(-1)).toBeNull();
	});
});

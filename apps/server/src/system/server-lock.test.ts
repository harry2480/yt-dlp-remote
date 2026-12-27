import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessInspection, ProcessInspector } from '../recording/process-identity';
import { acquireServerLock, runningServers, serverLockHeld } from './server-lock';

const STARTED = new Date('2026-12-05T10:00:00Z');

function inspector(table: Record<number, ProcessInspection>): ProcessInspector {
	return { inspect: async (pid) => table[pid] ?? { state: 'not_found' } };
}

describe('サーバーの印', () => {
	let dir: string;

	beforeEach(() => {
		dir = path.join(mkdtempSync(path.join(tmpdir(), 'livekeeper-lock-')), 'runtime');
	});

	afterEach(() => {
		rmSync(path.dirname(dir), { recursive: true, force: true });
	});

	it('動いているサーバーの印があれば true、終了時に消す', async () => {
		const running = inspector({ 100: { state: 'running', startedAt: STARTED } });
		const release = await acquireServerLock(dir, running, 100);
		expect(statSync(path.join(dir, 'server-100.json')).mode & 0o777).toBe(0o600);
		expect(await serverLockHeld(dir, running)).toBe(true);
		release();
		expect(readdirSync(dir)).toEqual([]);
		expect(await serverLockHeld(dir, running)).toBe(false);
	});

	it('異常終了して残った印は、プロセスが無い・PID が再利用されていれば無視する', async () => {
		await acquireServerLock(dir, inspector({ 100: { state: 'running', startedAt: STARTED } }), 100);
		expect(await serverLockHeld(dir, inspector({}))).toBe(false);
		const reused = inspector({
			100: { state: 'running', startedAt: new Date(STARTED.getTime() + 60_000) },
		});
		expect(await serverLockHeld(dir, reused)).toBe(false);
	});

	it('調べられないときや印が読めないときは、動いているとみなす', async () => {
		await acquireServerLock(dir, inspector({ 100: { state: 'running', startedAt: STARTED } }), 100);
		expect(await serverLockHeld(dir, inspector({ 100: { state: 'error' } }))).toBe(true);
		writeFileSync(path.join(dir, 'server-200.json'), '{broken');
		expect(await serverLockHeld(dir, inspector({}))).toBe(true);
	});

	it('印のディレクトリが無ければ false', async () => {
		expect(await serverLockHeld(dir, inspector({}))).toBe(false);
	});

	it('runningServers は開始時刻まで一致したサーバーの PID だけを返し、調べられない印を知らせる', async () => {
		await acquireServerLock(dir, inspector({ 100: { state: 'running', startedAt: STARTED } }), 100);
		await acquireServerLock(dir, inspector({ 200: { state: 'running', startedAt: STARTED } }), 200);
		await acquireServerLock(dir, inspector({ 300: { state: 'running', startedAt: STARTED } }), 300);
		const table = inspector({
			100: { state: 'running', startedAt: STARTED },
			// 200 は PID が再利用されている、300 は終了している
			200: { state: 'running', startedAt: new Date(STARTED.getTime() + 60_000) },
		});
		expect(await runningServers(dir, table)).toEqual({ pids: [100], uncertain: false });
		writeFileSync(path.join(dir, 'server-400.json'), '壊れた内容');
		expect(await runningServers(dir, table)).toEqual({ pids: [100], uncertain: true });
	});
});

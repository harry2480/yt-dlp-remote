import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	DEFAULT_MINIMUM_FREE_BYTES,
	evaluateCapacity,
	measureDirectoryBytes,
	readStorageUsage,
} from './capacity';
import { createStorageMonitor } from './storage-monitor';

const GB = 1024 ** 3;

describe('evaluateCapacity', () => {
	it('既定の最低空き容量は 10GB', () => {
		expect(DEFAULT_MINIMUM_FREE_BYTES).toBe(10 * GB);
	});

	it('空き容量が最低空き容量以上なら足りる', () => {
		expect(
			evaluateCapacity({ freeBytes: 10 * GB, minimumFreeBytes: 10 * GB, temporaryBytes: 0 }).ok,
		).toBe(true);
		expect(
			evaluateCapacity({ freeBytes: 10 * GB - 1, minimumFreeBytes: 10 * GB, temporaryBytes: 0 }).ok,
		).toBe(false);
	});

	it('録画中のファイルの大きさを、結合の作業領域として上乗せする', () => {
		const status = evaluateCapacity({
			freeBytes: 15 * GB,
			minimumFreeBytes: 10 * GB,
			temporaryBytes: 6 * GB,
		});
		expect(status).toEqual({
			ok: false,
			freeBytes: 15 * GB,
			requiredBytes: 16 * GB,
			minimumFreeBytes: 10 * GB,
			workingBytes: 6 * GB,
		});
	});
});

describe('容量の取得', () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(path.join(tmpdir(), 'ytlr-capacity-'));
		for (const dir of ['recordings', 'temporary/r1/attempt-1', 'partial']) {
			mkdirSync(path.join(root, dir), { recursive: true });
		}
		writeFileSync(path.join(root, 'recordings', 'a.mp4'), Buffer.alloc(100));
		writeFileSync(path.join(root, 'temporary', 'r1', 'attempt-1', 'b.mp4.part'), Buffer.alloc(30));
		writeFileSync(path.join(root, 'partial', 'c.mp4.part'), Buffer.alloc(7));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it('録画済み・一時ファイル・部分ファイルの容量を分けて数える', () => {
		const usage = readStorageUsage(root, () => ({ totalBytes: 1_000, freeBytes: 500 }));
		expect(usage).toEqual({
			totalBytes: 1_000,
			freeBytes: 500,
			recordingsBytes: 100,
			temporaryBytes: 30,
			partialBytes: 7,
		});
	});

	it('シンボリックリンクをたどらない', () => {
		symlinkSync(path.join(root, 'recordings'), path.join(root, 'partial', 'link'));
		expect(measureDirectoryBytes(path.join(root, 'partial'))).toBe(7);
	});

	it('存在しないディレクトリは 0', () => {
		expect(measureDirectoryBytes(path.join(root, 'missing'))).toBe(0);
	});

	it('監視は空き容量の不足・回復の切り替わりを知らせる', () => {
		let free = 20 * GB;
		const changes: boolean[] = [];
		const monitor = createStorageMonitor({
			root,
			readVolume: () => ({ totalBytes: 100 * GB, freeBytes: free }),
			onChange: (status) => changes.push(status.ok),
		});
		expect(monitor.latest()).toBeNull();
		expect(monitor.check().ok).toBe(true);
		monitor.check();
		free = 5 * GB;
		expect(monitor.check().ok).toBe(false);
		expect(monitor.latest()?.ok).toBe(false);
		free = 20 * GB;
		monitor.check();
		expect(changes).toEqual([true, false, true]);
	});
});

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exitIfRoot, isRoot, ROOT_REFUSED_MESSAGE } from './root-guard';

const SRC = path.resolve(import.meta.dirname, '..');

describe('root 権限での起動の拒否', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('実ユーザー・実効ユーザーのどちらかが 0 なら root とみなす', () => {
		expect(isRoot({ uid: 0, euid: 0 })).toBe(true);
		expect(isRoot({ uid: 501, euid: 0 })).toBe(true);
		expect(isRoot({ uid: 0, euid: 501 })).toBe(true);
		expect(isRoot({ uid: 501, euid: 501 })).toBe(false);
		expect(isRoot({ uid: -1, euid: -1 })).toBe(false);
	});

	it('root なら理由を標準エラー出力に書き、終了コード 1 で終わる', () => {
		const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
			throw new Error(`exit ${code}`);
		}) as typeof process.exit);
		expect(() => exitIfRoot({ uid: 501, euid: 0 })).toThrow('exit 1');
		expect(exit).toHaveBeenCalledWith(1);
		expect(stderr).toHaveBeenCalledWith(`${ROOT_REFUSED_MESSAGE}\n`);
	});

	it('一般ユーザーなら何もしない', () => {
		const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
		exitIfRoot({ uid: 501, euid: 501 });
		expect(exit).not.toHaveBeenCalled();
		expect(stderr).not.toHaveBeenCalled();
	});

	it('サーバー本体とすべての CLI の入口で、本処理より先に確かめる', () => {
		const cliFiles = readdirSync(path.join(SRC, 'cli'))
			.filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
			.map((name) => path.join('cli', name));
		expect(cliFiles.length).toBeGreaterThan(0);
		const entries: [string, RegExp][] = [
			['main.ts', /if \(isEntryPoint\(\)\) \{\n(?:\t\/\/[^\n]*\n)*\texitIfRoot\(\);\n/],
			...cliFiles.map((file): [string, RegExp] => [
				file,
				/\nexitIfRoot\(\);\n(?:try \{\n\t)?(?:process\.exitCode = await )?main\(/,
			]),
		];
		for (const [file, pattern] of entries) {
			expect(readFileSync(path.join(SRC, file), 'utf8'), file).toMatch(pattern);
		}
	});
});

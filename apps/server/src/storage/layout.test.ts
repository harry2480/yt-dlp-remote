import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	ensureStorageLayout,
	placeIntoStorage,
	resolveStorageRoot,
	temporaryAttemptDirectory,
} from './layout';
import { PathOutsideRootError } from './safe-path';

describe('resolveStorageRoot', () => {
	it('既定は ~/Movies/LiveKeeper', () => {
		expect(resolveStorageRoot({}, '/Users/a')).toBe('/Users/a/Movies/LiveKeeper');
	});

	it('LIVEKEEPER_RECORDINGS_DIR で変更でき、相対パスは拒否する', () => {
		expect(resolveStorageRoot({ LIVEKEEPER_RECORDINGS_DIR: '/Volumes/x/rec/' }, '/Users/a')).toBe(
			'/Volumes/x/rec',
		);
		expect(() => resolveStorageRoot({ LIVEKEEPER_RECORDINGS_DIR: 'rec' }, '/Users/a')).toThrow();
	});
});

/** 配置して、一時ファイル側を外すところまで行う */
function moveIntoStorage(input: Parameters<typeof placeIntoStorage>[0]): string {
	const placed = placeIntoStorage(input);
	placed.releaseSource();
	return placed.target;
}

describe('保存先のディレクトリ構成とファイルの配置', () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(path.join(os.tmpdir(), 'livekeeper-layout-'));
		ensureStorageLayout(root);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function temporaryFile(name: string, content: string) {
		const directory = temporaryAttemptDirectory(root, 'rec-1', 1);
		mkdirSync(directory, { recursive: true });
		const file = path.join(directory, name);
		writeFileSync(file, content);
		return file;
	}

	it('recordings・temporary・partial を作る', () => {
		for (const name of ['recordings', 'temporary', 'partial']) {
			expect(statSync(path.join(root, name)).isDirectory()).toBe(true);
		}
	});

	it('一時ディレクトリは temporary/<録画ジョブID>/attempt-N', () => {
		expect(temporaryAttemptDirectory(root, 'rec-1', 2)).toBe(
			path.join(root, 'temporary', 'rec-1', 'attempt-2'),
		);
		expect(() => temporaryAttemptDirectory(root, '../x', 1)).toThrow();
		expect(() => temporaryAttemptDirectory(root, 'rec-1', 0)).toThrow();
	});

	it('一時ファイルを recordings/ へ移す', () => {
		const source = temporaryFile('dQw4w9WgXcQ.mp4', 'video');
		const target = moveIntoStorage({
			root,
			sourcePath: source,
			destination: 'recordings',
			fileName: 'a.mp4',
		});
		expect(target).toBe(path.join(root, 'recordings', 'a.mp4'));
		expect(readFileSync(target, 'utf8')).toBe('video');
		expect(existsSync(source)).toBe(false);
	});

	it('同名のファイルを上書きせず、連番を付ける', () => {
		writeFileSync(path.join(root, 'recordings', 'a.mp4'), 'existing');
		writeFileSync(path.join(root, 'recordings', 'a_2.mp4'), 'existing-2');
		const target = moveIntoStorage({
			root,
			sourcePath: temporaryFile('x.mp4', 'new'),
			destination: 'recordings',
			fileName: 'a.mp4',
		});
		expect(target).toBe(path.join(root, 'recordings', 'a_3.mp4'));
		expect(readFileSync(path.join(root, 'recordings', 'a.mp4'), 'utf8')).toBe('existing');
		expect(readFileSync(path.join(root, 'recordings', 'a_2.mp4'), 'utf8')).toBe('existing-2');
	});

	it('部分ファイルは partial/ へ移す', () => {
		const target = moveIntoStorage({
			root,
			sourcePath: temporaryFile('x.mp4.part', 'part'),
			destination: 'partial',
			fileName: 'a.mp4.part',
		});
		expect(target).toBe(path.join(root, 'partial', 'a.mp4.part'));
	});

	it('temporary/ 以外のファイルや、パスを含む名前は扱わない', () => {
		const completed = path.join(root, 'recordings', 'done.mp4');
		writeFileSync(completed, 'x');
		expect(() =>
			moveIntoStorage({ root, sourcePath: completed, destination: 'partial', fileName: 'a.mp4' }),
		).toThrow(PathOutsideRootError);
		expect(() =>
			moveIntoStorage({
				root,
				sourcePath: temporaryFile('y.mp4', 'x'),
				destination: 'recordings',
				fileName: '../../escape.mp4',
			}),
		).toThrow(PathOutsideRootError);
	});

	it('元のファイルは releaseSource を呼ぶまで残す', () => {
		const source = temporaryFile('z.mp4', 'video');
		const placed = placeIntoStorage({
			root,
			sourcePath: source,
			destination: 'recordings',
			fileName: 'z.mp4',
		});
		expect(existsSync(source)).toBe(true);
		expect(readFileSync(placed.target, 'utf8')).toBe('video');
		placed.releaseSource();
		expect(existsSync(source)).toBe(false);
	});

	it('ハードリンクを作れない保存先では、上書きしないコピーに切り替える', () => {
		writeFileSync(path.join(root, 'recordings', 'a.mp4'), 'existing');
		const unsupported = () => {
			throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
		};
		const target = moveIntoStorage({
			root,
			sourcePath: temporaryFile('c.mp4', 'copied'),
			destination: 'recordings',
			fileName: 'a.mp4',
			link: unsupported,
		});
		expect(target).toBe(path.join(root, 'recordings', 'a_2.mp4'));
		expect(readFileSync(target, 'utf8')).toBe('copied');
		expect(readFileSync(path.join(root, 'recordings', 'a.mp4'), 'utf8')).toBe('existing');
	});

	it('サブディレクトリの下に元の名前のまま置ける', () => {
		const target = moveIntoStorage({
			root,
			sourcePath: temporaryFile('v.f137.mp4.part-Frag12', 'frag'),
			destination: 'partial',
			fileName: 'v.f137.mp4.part-Frag12',
			subdirectory: 'rec-1/attempt-1',
		});
		expect(target).toBe(path.join(root, 'partial', 'rec-1', 'attempt-1', 'v.f137.mp4.part-Frag12'));
	});

	it('保存先のディレクトリがシンボリックリンクなら、構成の準備でエラーにする', () => {
		const other = mkdtempSync(path.join(os.tmpdir(), 'livekeeper-layout-other-'));
		try {
			rmSync(path.join(root, 'partial'), { recursive: true });
			symlinkSync(other, path.join(root, 'partial'));
			expect(() => ensureStorageLayout(root)).toThrow();
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});
});

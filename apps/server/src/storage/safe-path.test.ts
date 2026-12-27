import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertWithinRoot, PathOutsideRootError, resolveWithinRoot } from './safe-path';

describe('許可ルート配下のパス検証', () => {
	let base: string;
	let root: string;
	let outside: string;

	beforeEach(() => {
		base = mkdtempSync(path.join(os.tmpdir(), 'livekeeper-safe-path-'));
		root = path.join(base, 'root');
		outside = path.join(base, 'outside');
		mkdirSync(path.join(root, 'recordings'), { recursive: true });
		mkdirSync(outside);
		writeFileSync(path.join(outside, 'secret.txt'), 'x');
	});

	afterEach(() => {
		rmSync(base, { recursive: true, force: true });
	});

	it('ルート配下の相対パスを絶対パスに解決する（存在しないパスも可）', () => {
		expect(resolveWithinRoot(root, 'recordings/a.mp4')).toBe(
			path.join(root, 'recordings', 'a.mp4'),
		);
		expect(resolveWithinRoot(root, 'temporary/new/a.mp4')).toBe(
			path.join(root, 'temporary', 'new', 'a.mp4'),
		);
	});

	it.each([
		'../outside/secret.txt',
		'recordings/../../outside/secret.txt',
		'/etc/passwd',
		'recordings/\0.mp4',
	])('ルート外を指す %s を拒否する', (relative) => {
		expect(() => resolveWithinRoot(root, relative)).toThrow(PathOutsideRootError);
	});

	it('ルート外を指すシンボリックリンクを経由するパスを拒否する', () => {
		symlinkSync(outside, path.join(root, 'recordings', 'link'));
		expect(() => resolveWithinRoot(root, 'recordings/link/secret.txt')).toThrow(
			PathOutsideRootError,
		);
		expect(() => resolveWithinRoot(root, 'recordings/link/new.mp4')).toThrow(PathOutsideRootError);
	});

	it('ルート外のファイルを指すシンボリックリンク自体も拒否する', () => {
		symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'recordings', 'file-link'));
		expect(() => assertWithinRoot(root, path.join(root, 'recordings', 'file-link'))).toThrow(
			PathOutsideRootError,
		);
	});

	it('リンク先が存在しない（切れた）シンボリックリンクも拒否する', () => {
		symlinkSync(path.join(outside, 'not-yet'), path.join(root, 'recordings', 'dangling'));
		expect(() => resolveWithinRoot(root, 'recordings/dangling/x.mp4')).toThrow(
			PathOutsideRootError,
		);
		expect(() => resolveWithinRoot(root, 'recordings/dangling')).toThrow(PathOutsideRootError);
	});

	it('「..」で始まるだけの名前はルートの外とみなさない', () => {
		expect(resolveWithinRoot(root, 'recordings/..video.mp4')).toBe(
			path.join(root, 'recordings', '..video.mp4'),
		);
	});

	it('ルート配下を指すシンボリックリンクは許可する', () => {
		symlinkSync(path.join(root, 'recordings'), path.join(root, 'alias'));
		expect(resolveWithinRoot(root, 'alias/a.mp4')).toBe(path.join(root, 'alias', 'a.mp4'));
	});

	it('ルート自体がシンボリックリンクでも配下のパスを扱える', () => {
		const linkedRoot = path.join(base, 'linked-root');
		symlinkSync(root, linkedRoot);
		expect(resolveWithinRoot(linkedRoot, 'recordings/a.mp4')).toBe(
			path.join(linkedRoot, 'recordings', 'a.mp4'),
		);
	});
});

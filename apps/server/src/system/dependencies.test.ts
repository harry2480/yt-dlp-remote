import { describe, expect, it } from 'vitest';
import { createDependencyChecker, isHomebrewManaged, parseVersion } from './dependencies';

describe('parseVersion', () => {
	it('yt-dlp・FFmpeg・FFprobe のバージョンを 1 行目から取り出す', () => {
		expect(parseVersion('yt-dlp', '2026.11.30\n')).toBe('2026.11.30');
		expect(
			parseVersion('ffmpeg', 'ffmpeg version 7.1 Copyright (c) 2000-2024 the FFmpeg developers\n'),
		).toBe('7.1');
		expect(parseVersion('ffprobe', 'ffprobe version n7.1-12-g1234 Copyright\n')).toBe(
			'n7.1-12-g1234',
		);
	});

	it('想定外の出力（エラーメッセージや空）は null にし、出力をそのまま返さない', () => {
		expect(parseVersion('yt-dlp', '')).toBeNull();
		expect(parseVersion('yt-dlp', 'ERROR: proxy https://user:secret@example.com\n')).toBeNull();
		expect(parseVersion('ffmpeg', 'something else\n')).toBeNull();
	});
});

describe('createDependencyChecker', () => {
	it('未設定・相対パス・起動失敗・正常を区別し、固定の引数で調べる', async () => {
		const calls: { file: string; args: string[] }[] = [];
		const checker = createDependencyChecker({
			paths: { 'yt-dlp': '/opt/bin/yt-dlp', ffmpeg: 'ffmpeg' },
			runVersion: async (file, args) => {
				calls.push({ file, args });
				return '2026.11.30\n';
			},
		});
		expect(await checker.check()).toMatchObject([
			{ name: 'yt-dlp', path: '/opt/bin/yt-dlp', version: '2026.11.30', status: 'available' },
			{ name: 'ffmpeg', path: 'ffmpeg', version: null, status: 'unavailable' },
			{ name: 'ffprobe', path: null, version: null, status: 'not_configured' },
		]);
		// 相対パスは実行しない。yt-dlp は利用者の設定ファイルを読まない
		expect(calls).toEqual([{ file: '/opt/bin/yt-dlp', args: ['--ignore-config', '--version'] }]);
	});

	it('起動に失敗したツールは unavailable にする', async () => {
		const checker = createDependencyChecker({
			paths: { ffprobe: '/missing/ffprobe' },
			runVersion: async () => {
				throw new Error('ENOENT');
			},
		});
		const result = await checker.check();
		expect(result.find((d) => d.name === 'ffprobe')).toMatchObject({ status: 'unavailable' });
	});

	it('結果を一定時間使い回す', async () => {
		let time = 0;
		let runs = 0;
		const checker = createDependencyChecker({
			paths: { 'yt-dlp': '/opt/bin/yt-dlp' },
			runVersion: async () => {
				runs += 1;
				return '2026.11.30\n';
			},
			cacheMs: 1_000,
			now: () => time,
		});
		await checker.check();
		await checker.check();
		expect(runs).toBe(1);
		time = 1_000;
		await checker.check();
		expect(runs).toBe(2);
	});
});

describe('isHomebrewManaged', () => {
	it('実体が Homebrew の Cellar にあるか、Homebrew の既定の場所なら Homebrew 管理とみなす', () => {
		expect(
			isHomebrewManaged('/usr/local/bin/yt-dlp', '/usr/local/Cellar/yt-dlp/2026.11.30/bin/yt-dlp'),
		).toBe(true);
		expect(isHomebrewManaged('/opt/homebrew/bin/ffmpeg', null)).toBe(true);
		expect(isHomebrewManaged('/usr/local/bin/yt-dlp', '/usr/local/bin/yt-dlp')).toBe(false);
		expect(isHomebrewManaged('/Users/me/bin/yt-dlp', null)).toBe(false);
	});
});

import { describe, expect, it } from 'vitest';
import { createDependencyChecker, homebrewFormula, parseVersion } from './dependencies';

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
		expect((await checker.check()).items).toMatchObject([
			{ name: 'yt-dlp', path: '/opt/bin/yt-dlp', version: '2026.11.30', status: 'available' },
			{ name: 'ffmpeg', path: 'ffmpeg', version: null, status: 'unavailable', managedBy: null },
			{ name: 'ffprobe', path: null, version: null, status: 'not_configured' },
		]);
		// 相対パスは実行しない。yt-dlp は利用者の設定ファイルを読まない
		expect(calls).toEqual([
			{ file: '/opt/bin/yt-dlp', args: ['--ignore-config', '--no-plugin-dirs', '--version'] },
		]);
	});

	it('起動に失敗したツールは unavailable にする', async () => {
		const checker = createDependencyChecker({
			paths: { ffprobe: '/missing/ffprobe' },
			runVersion: async () => {
				throw new Error('ENOENT');
			},
		});
		const { items } = await checker.check();
		expect(items.find((d) => d.name === 'ffprobe')).toMatchObject({ status: 'unavailable' });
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

describe('homebrewFormula', () => {
	it('実体のパスの Cellar から formula 名を取り出す', () => {
		expect(homebrewFormula('/usr/local/Cellar/yt-dlp/2026.11.30/bin/yt-dlp')).toBe('yt-dlp');
		expect(homebrewFormula('/opt/homebrew/Cellar/ffmpeg/7.1/bin/ffprobe')).toBe('ffmpeg');
		expect(homebrewFormula('/opt/homebrew/Cellar/ffmpeg@7/7.1/bin/ffmpeg')).toBe('ffmpeg@7');
	});

	it('Cellar を通らないもの（pip で入れたもの、実体を読めないもの）は Homebrew 管理としない', () => {
		expect(homebrewFormula('/opt/homebrew/bin/yt-dlp')).toBeNull();
		expect(homebrewFormula('/usr/local/bin/yt-dlp')).toBeNull();
		expect(homebrewFormula(null)).toBeNull();
	});
});

describe('createDependencyChecker の更新案内', () => {
	it('実体の formula に合わせて更新のコマンドを案内する', async () => {
		const checker = createDependencyChecker({
			paths: { 'yt-dlp': '/opt/homebrew/bin/yt-dlp', ffprobe: '/opt/homebrew/bin/ffprobe' },
			runVersion: async () => 'ffprobe version 7.1 x\n',
			realPath: (file) =>
				file.endsWith('ffprobe') ? '/opt/homebrew/Cellar/ffmpeg@7/7.1/bin/ffprobe' : file,
		});
		const { items } = await checker.check();
		expect(items.find((d) => d.name === 'yt-dlp')).toMatchObject({
			managedBy: 'other',
			updateCommand: null,
		});
		expect(items.find((d) => d.name === 'ffprobe')).toMatchObject({
			managedBy: 'homebrew',
			updateCommand: 'brew upgrade ffmpeg@7',
		});
	});

	it('確認の途中で確かめ直しを受けても、重ねて起動せず、結果と時刻を組で返す', async () => {
		let time = 100;
		let runs = 0;
		let release: (() => void) | undefined;
		const checker = createDependencyChecker({
			paths: { 'yt-dlp': '/opt/bin/yt-dlp' },
			runVersion: async () => {
				runs += 1;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return '2026.11.30\n';
			},
			realPath: () => null,
			now: () => time,
		});
		const first = checker.check(true);
		time = 200;
		const second = checker.check(true);
		release?.();
		expect((await first).at).toBe(100);
		expect((await second).at).toBe(100);
		expect(runs).toBe(1);
		// 終われば、確かめ直しで再び起動する
		const third = checker.check(true);
		await Promise.resolve();
		release?.();
		expect((await third).at).toBe(200);
		expect(runs).toBe(2);
	});
});

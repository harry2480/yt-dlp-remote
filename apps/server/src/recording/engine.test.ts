import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createSpawnRecordingEngine, isFfprobeOutsideFfmpegDirectory, toolPath } from './engine';

function fakeSpawn() {
	const calls: { file: string; args: readonly string[]; options: SpawnOptions }[] = [];
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const child = Object.assign(new EventEmitter(), {
		pid: 4321,
		stdout,
		stderr,
		exitCode: null,
		signalCode: null,
	}) as unknown as ChildProcess;
	const spawn = (file: string, args: readonly string[], options: SpawnOptions) => {
		calls.push({ file, args, options });
		return child;
	};
	return { spawn, calls, child, stdout, stderr };
}

const spec = {
	recordingId: 'rec-1',
	videoId: 'dQw4w9WgXcQ',
	quality: '1080p',
	liveFromStart: true,
	waitForLive: false,
	outputTemplate: '/tmp/livekeeper/rec-1/%(id)s.%(ext)s',
	workingDirectory: '/tmp/livekeeper/rec-1',
} as const;

describe('createSpawnRecordingEngine', () => {
	it('shell を使わず、絶対パスの実行ファイルと配列引数で起動する', () => {
		const { spawn, calls } = fakeSpawn();
		createSpawnRecordingEngine({ executablePath: '/opt/homebrew/bin/yt-dlp', spawn }).start(spec);
		expect(calls).toHaveLength(1);
		const [call] = calls;
		expect(call?.file).toBe('/opt/homebrew/bin/yt-dlp');
		expect(call?.options.shell).toBe(false);
		expect(call?.options.detached).toBe(true);
		expect(call?.options.cwd).toBe('/tmp/livekeeper/rec-1');
		expect(call?.args).toContain('--ignore-config');
		expect(call?.args.at(-2)).toBe('--');
		expect(call?.args.at(-1)).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
	});

	it('PATH を設定した実行ファイルのディレクトリと /usr/bin・/bin に絞り、FFmpeg を --ffmpeg-location で渡す', () => {
		const { spawn, calls } = fakeSpawn();
		const original = process.env.PATH;
		process.env.PATH = '/Users/me/evil/bin:/opt/homebrew/bin:/usr/bin:/bin';
		try {
			createSpawnRecordingEngine({
				executablePath: '/opt/homebrew/bin/yt-dlp',
				ffmpegPath: '/usr/local/ffmpeg/bin/ffmpeg',
				ffprobePath: '/usr/local/ffmpeg/bin/ffprobe',
				spawn,
			}).start(spec);
		} finally {
			process.env.PATH = original;
		}
		const [call] = calls;
		expect(call?.options.env?.PATH).toBe('/opt/homebrew/bin:/usr/local/ffmpeg/bin:/usr/bin:/bin');
		const args = call?.args ?? [];
		expect(args[args.indexOf('--ffmpeg-location') + 1]).toBe('/usr/local/ffmpeg/bin/ffmpeg');
		expect(args).toContain('--no-plugin-dirs');
	});

	it('ダウンロード開始の出力で録画開始を通知し、終了コードと標準エラーを返す', async () => {
		const { spawn, child, stdout, stderr } = fakeSpawn();
		const process = createSpawnRecordingEngine({ executablePath: '/usr/bin/yt-dlp', spawn }).start(
			spec,
		);
		let started = 0;
		const lines: string[] = [];
		process.onRecordingStarted(() => started++);
		process.onProgress((line) => lines.push(line));

		stdout.write('[youtube] Extracting URL\n');
		stdout.write('[download] Destination: x.mp4\n[download] 1 KiB\n');
		stderr.write('ERROR: boom\n');
		await new Promise((resolve) => setImmediate(resolve));
		child.emit('close', 1, null);

		expect(await process.exited).toEqual({
			exitCode: 1,
			signal: null,
			stderrTail: 'ERROR: boom\n',
		});
		expect(started).toBe(1);
		expect(lines).toEqual([
			'[youtube] Extracting URL',
			'[download] Destination: x.mp4',
			'[download] 1 KiB',
		]);
	});

	it('起動に失敗した場合は exited が reject される', async () => {
		const { spawn, child } = fakeSpawn();
		const process = createSpawnRecordingEngine({ executablePath: '/usr/bin/yt-dlp', spawn }).start(
			spec,
		);
		child.emit('error', new Error('ENOENT'));
		await expect(process.exited).rejects.toThrow('ENOENT');
	});
});

describe('toolPath', () => {
	it('設定した実行ファイルのディレクトリを先に、/usr/bin・/bin を後に、重複なく並べる', () => {
		expect(
			toolPath([
				'/opt/homebrew/bin/yt-dlp',
				'/opt/homebrew/bin/ffmpeg',
				'/opt/homebrew/bin/ffprobe',
			]),
		).toBe('/opt/homebrew/bin:/usr/bin:/bin');
		expect(toolPath(['/usr/bin/yt-dlp'])).toBe('/usr/bin:/bin');
	});

	it('未設定・相対パスの実行ファイルは PATH に入れない', () => {
		expect(toolPath([undefined, null, 'bin/yt-dlp', ''])).toBe('/usr/bin:/bin');
	});
});

describe('isFfprobeOutsideFfmpegDirectory', () => {
	it('FFprobe が FFmpeg と別のディレクトリにあるときだけ true', () => {
		expect(
			isFfprobeOutsideFfmpegDirectory({
				ffmpeg: '/opt/homebrew/bin/ffmpeg',
				ffprobe: '/opt/homebrew/bin/ffprobe',
			}),
		).toBe(false);
		expect(
			isFfprobeOutsideFfmpegDirectory({
				ffmpeg: '/opt/homebrew/bin/ffmpeg',
				ffprobe: '/usr/local/bin/ffprobe',
			}),
		).toBe(true);
		expect(isFfprobeOutsideFfmpegDirectory({ ffmpeg: '/opt/homebrew/bin/ffmpeg' })).toBe(false);
		expect(isFfprobeOutsideFfmpegDirectory({})).toBe(false);
	});
});

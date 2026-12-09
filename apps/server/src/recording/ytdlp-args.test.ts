import { describe, expect, it } from 'vitest';
import { YTDLP_PROGRESS_TEMPLATE } from './progress';
import { buildYtDlpCommand, type YtDlpCommandOptions } from './ytdlp-args';

const base: YtDlpCommandOptions = {
	executablePath: '/opt/homebrew/bin/yt-dlp',
	videoId: 'dQw4w9WgXcQ',
	quality: '1080p',
	liveFromStart: false,
	outputTemplate: '/Users/me/Movies/YouTubeLiveRecorder/temporary/job-1/%(id)s.%(ext)s',
};

describe('buildYtDlpCommand', () => {
	it('固定の実行ファイルと配列引数を返す', () => {
		const command = buildYtDlpCommand(base);
		expect(command.file).toBe('/opt/homebrew/bin/yt-dlp');
		expect(command.args).toEqual([
			'--ignore-config',
			'--no-plugin-dirs',
			'--no-playlist',
			'--newline',
			'--progress-template',
			YTDLP_PROGRESS_TEMPLATE,
			'--no-overwrites',
			'--extractor-retries',
			'5',
			'--retry-sleep',
			'extractor:exp=2:60',
			'--retry-sleep',
			'fragment:exp=1:10',
			'-f',
			'bv*[height<=1080]+ba/b[height<=1080]',
			'-S',
			'res,fps,vcodec:h264,acodec:aac',
			'--merge-output-format',
			'mp4/mkv',
			'-o',
			base.outputTemplate,
			'--',
			'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		]);
	});

	it('必須の安全オプションを常に含み、URL は -- の直後で最後に置く', () => {
		for (const quality of ['best', '480p', 'audio_only'] as const) {
			for (const liveFromStart of [true, false]) {
				const { args } = buildYtDlpCommand({ ...base, quality, liveFromStart });
				expect(args).toContain('--ignore-config');
				expect(args).toContain('--no-plugin-dirs');
				expect(args).toContain('--no-playlist');
				expect(args.at(-2)).toBe('--');
				expect(args.at(-1)).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
				expect(args.indexOf('--')).toBe(args.length - 2);
			}
		}
	});

	it('配信開始待ちでは yt-dlp の待機機能を使い、URL は最後に置く', () => {
		const { args } = buildYtDlpCommand({ ...base, waitForLive: true });
		expect(
			args.slice(args.indexOf('--wait-for-video'), args.indexOf('--wait-for-video') + 2),
		).toEqual(['--wait-for-video', '30-120']);
		expect(args.at(-1)).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
		expect(buildYtDlpCommand(base).args).not.toContain('--wait-for-video');
	});

	it('配信開始時点からの録画を指定できる', () => {
		expect(buildYtDlpCommand({ ...base, liveFromStart: true }).args).toContain('--live-from-start');
		expect(buildYtDlpCommand(base).args).not.toContain('--live-from-start');
	});

	it('音声のみは m4a を指定し、映像の結合形式を付けない', () => {
		const { args } = buildYtDlpCommand({ ...base, quality: 'audio_only' });
		expect(args[args.indexOf('-f') + 1]).toBe('ba[ext=m4a]');
		expect(args).not.toContain('--merge-output-format');
		expect(args).not.toContain('-S');
	});

	it('映像は同じ解像度・フレームレートなら H.264 と AAC を優先する', () => {
		for (const quality of ['best', '2160p', '1080p', '480p'] as const) {
			const { args } = buildYtDlpCommand({ ...base, quality });
			expect(args[args.indexOf('-S') + 1]).toBe('res,fps,vcodec:h264,acodec:aac');
			expect(args.indexOf('-S')).toBeLessThan(args.indexOf('--'));
		}
	});

	it('FFmpeg を設定していれば --ffmpeg-location で渡し、PATH から探させない', () => {
		const { args } = buildYtDlpCommand({ ...base, ffmpegPath: '/opt/homebrew/bin/ffmpeg' });
		expect(
			args.slice(args.indexOf('--ffmpeg-location'), args.indexOf('--ffmpeg-location') + 2),
		).toEqual(['--ffmpeg-location', '/opt/homebrew/bin/ffmpeg']);
		expect(args.indexOf('--ffmpeg-location')).toBeLessThan(args.indexOf('--'));
		expect(buildYtDlpCommand(base).args).not.toContain('--ffmpeg-location');
		expect(() => buildYtDlpCommand({ ...base, ffmpegPath: 'ffmpeg' })).toThrow();
		expect(() => buildYtDlpCommand({ ...base, ffmpegPath: '/opt/ffmpeg\n--exec x' })).toThrow();
	});

	it('不正な動画 ID では組み立てない', () => {
		expect(() => buildYtDlpCommand({ ...base, videoId: '--exec=evil' })).toThrow();
	});

	it('実行ファイルと出力先は絶対パスに限る', () => {
		expect(() => buildYtDlpCommand({ ...base, executablePath: 'yt-dlp' })).toThrow();
		expect(() => buildYtDlpCommand({ ...base, outputTemplate: 'out/%(id)s.%(ext)s' })).toThrow();
		expect(() => buildYtDlpCommand({ ...base, outputTemplate: '/tmp/a\n--exec x' })).toThrow();
	});
});

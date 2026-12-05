import { describe, expect, it } from 'vitest';
import {
	createMediaPostProcessor,
	ffmpegMergeArgs,
	ffprobeArgs,
	parseProbeOutput,
} from './media-post-process';

describe('parseProbeOutput', () => {
	it('映像・音声のコーデックと長さを取り出す', () => {
		const output = JSON.stringify({
			streams: [
				{ codec_type: 'video', codec_name: 'h264' },
				{ codec_type: 'audio', codec_name: 'aac' },
			],
			format: { format_name: 'mov,mp4', duration: '3600.6' },
		});
		expect(parseProbeOutput(output)).toEqual({
			ok: true,
			formatName: 'mov,mp4',
			videoCodec: 'h264',
			audioCodec: 'aac',
			durationSeconds: 3601,
		});
	});

	it('長さが不明でもストリームがあれば読み取れたとみなす', () => {
		const output = JSON.stringify({
			streams: [{ codec_type: 'audio', codec_name: 'aac' }],
			format: { duration: 'N/A' },
		});
		expect(parseProbeOutput(output)).toMatchObject({
			ok: true,
			videoCodec: null,
			durationSeconds: null,
		});
	});

	it.each([
		['壊れた JSON', '{'],
		['ストリームが無い', JSON.stringify({ streams: [], format: {} })],
		['データのストリームだけ', JSON.stringify({ streams: [{ codec_type: 'data' }] })],
		['null', 'null'],
	])('%s は失敗', (_label, output) => {
		expect(parseProbeOutput(output).ok).toBe(false);
	});
});

describe('引数', () => {
	it('FFprobe は JSON で必要な項目だけを出す', () => {
		expect(ffprobeArgs('/a/b.mp4')).toEqual([
			'-v',
			'error',
			'-show_entries',
			'format=format_name,duration:stream=codec_type,codec_name',
			'-of',
			'json',
			'-i',
			'/a/b.mp4',
		]);
	});

	it('FFmpeg は再エンコードせず、上書きもしない', () => {
		const args = ffmpegMergeArgs('/a/v.mp4', '/a/a.m4a', '/a/out.mp4', 'mp4');
		expect(args).toContain('-n');
		expect(args.slice(args.indexOf('-c'), args.indexOf('-c') + 2)).toEqual(['-c', 'copy']);
		expect(args).toContain('+faststart');
		expect(args.at(-1)).toBe('/a/out.mp4');
		expect(ffmpegMergeArgs('/a/v.webm', '/a/a.m4a', '/a/out.mkv', 'mkv')).not.toContain(
			'+faststart',
		);
	});
});

describe('createMediaPostProcessor', () => {
	it('実行ファイルは絶対パスに限る', () => {
		expect(() =>
			createMediaPostProcessor({
				ffmpegPath: 'ffmpeg',
				ffprobePath: '/usr/bin/ffprobe',
				availableBytes: () => 0,
			}),
		).toThrow();
	});
});

import { describe, expect, it } from 'vitest';
import { chooseContainer } from './container';

describe('chooseContainer（§7.7）', () => {
	it.each([
		['h264', 'aac', 'mp4'],
		['hevc', 'aac', 'mp4'],
		['av1', 'mp3', 'mp4'],
		['H264', 'AAC', 'mp4'],
		['h264', null, 'mp4'],
		['vp9', 'aac', 'mkv'],
		['h264', 'opus', 'mkv'],
		['vp9', 'opus', 'mkv'],
		[null, 'aac', 'm4a'],
		[null, 'opus', 'mkv'],
		[null, null, 'mkv'],
	] as const)('映像 %s・音声 %s → %s', (videoCodec, audioCodec, expected) => {
		expect(chooseContainer({ videoCodec, audioCodec })).toBe(expected);
	});
});

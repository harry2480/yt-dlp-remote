import { RECORDING_QUALITIES } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { isAudioOnly, toYtDlpFormat } from './quality';

describe('toYtDlpFormat', () => {
	it.each([
		['best', 'bv*+ba/b'],
		['2160p', 'bv*[height<=2160]+ba/b[height<=2160]'],
		['1440p', 'bv*[height<=1440]+ba/b[height<=1440]'],
		['1080p', 'bv*[height<=1080]+ba/b[height<=1080]'],
		['720p', 'bv*[height<=720]+ba/b[height<=720]'],
		['480p', 'bv*[height<=480]+ba/b[height<=480]'],
		['audio_only', 'ba[ext=m4a]'],
	] as const)('%s を %s に変換する', (quality, expected) => {
		expect(toYtDlpFormat(quality)).toBe(expected);
	});

	it('すべての品質に変換先がある', () => {
		for (const quality of RECORDING_QUALITIES) {
			expect(toYtDlpFormat(quality)).not.toBe('');
		}
	});
});

describe('toYtDlpFormat（想定外の値）', () => {
	it('未定義の品質は例外にする', () => {
		expect(() => toYtDlpFormat('999p' as never)).toThrow();
	});
});

describe('isAudioOnly', () => {
	it('音声のみの品質だけを真とする', () => {
		expect(isAudioOnly('audio_only')).toBe(true);
		expect(isAudioOnly('best')).toBe(false);
	});
});

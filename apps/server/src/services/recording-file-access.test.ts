import { describe, expect, it } from 'vitest';
import { isBrowserPlayable, parseRangeHeader } from './recording-file-access';

describe('parseRangeHeader', () => {
	it('単一の範囲・開始だけ・末尾からの範囲を解釈する', () => {
		expect(parseRangeHeader('bytes=0-9', 100)).toEqual({
			kind: 'partial',
			range: { start: 0, end: 9 },
		});
		expect(parseRangeHeader('bytes=90-', 100)).toEqual({
			kind: 'partial',
			range: { start: 90, end: 99 },
		});
		expect(parseRangeHeader('bytes=-10', 100)).toEqual({
			kind: 'partial',
			range: { start: 90, end: 99 },
		});
	});

	it('ファイルより大きい終わりや末尾の長さは、ファイルの大きさに収める', () => {
		expect(parseRangeHeader('bytes=50-1000', 100)).toEqual({
			kind: 'partial',
			range: { start: 50, end: 99 },
		});
		expect(parseRangeHeader('bytes=-1000', 100)).toEqual({
			kind: 'partial',
			range: { start: 0, end: 99 },
		});
	});

	it('ファイルの外を指す範囲は満たせない', () => {
		expect(parseRangeHeader('bytes=100-', 100)).toEqual({ kind: 'unsatisfiable' });
		expect(parseRangeHeader('bytes=-0', 100)).toEqual({ kind: 'unsatisfiable' });
		expect(parseRangeHeader('bytes=0-', 0)).toEqual({ kind: 'unsatisfiable' });
	});

	it('無い・解釈できない・複数の範囲は、全体を返すものとして扱う', () => {
		expect(parseRangeHeader(undefined, 100)).toEqual({ kind: 'full' });
		expect(parseRangeHeader('items=0-9', 100)).toEqual({ kind: 'full' });
		expect(parseRangeHeader('bytes=0-9,20-29', 100)).toEqual({ kind: 'full' });
		expect(parseRangeHeader('bytes=9-0', 100)).toEqual({ kind: 'full' });
		expect(parseRangeHeader('bytes=-', 100)).toEqual({ kind: 'full' });
	});
});

describe('isBrowserPlayable', () => {
	const video = { fileType: 'video', videoCodec: null };

	it('ブラウザで再生できるコンテナの動画だけを直接配信の対象にする', () => {
		expect(isBrowserPlayable({ ...video, containerFormat: 'mp4' })).toBe(true);
		expect(isBrowserPlayable({ ...video, containerFormat: 'WEBM' })).toBe(true);
		expect(isBrowserPlayable({ ...video, containerFormat: 'mkv' })).toBe(false);
		expect(isBrowserPlayable({ ...video, containerFormat: null })).toBe(false);
		expect(isBrowserPlayable({ ...video, fileType: 'partial', containerFormat: 'mp4' })).toBe(
			false,
		);
	});

	it('映像のコーデックが分かっていれば、それも確かめる', () => {
		expect(isBrowserPlayable({ ...video, containerFormat: 'mp4', videoCodec: 'h264' })).toBe(true);
		expect(isBrowserPlayable({ ...video, containerFormat: 'mp4', videoCodec: 'mpeg2video' })).toBe(
			false,
		);
	});
});

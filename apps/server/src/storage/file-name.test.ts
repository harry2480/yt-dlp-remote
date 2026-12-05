import { describe, expect, it } from 'vitest';
import {
	buildRecordingFileName,
	formatFileTimestamp,
	MAX_FILE_NAME_BYTES,
	sanitizeFileNameComponent,
	truncateUtf8,
	utf8Length,
	withSequenceNumber,
} from './file-name';

const VIDEO = 'dQw4w9WgXcQ';
// 2026-12-20 18:00:05 (Asia/Tokyo)
const STARTED = new Date('2026-12-20T09:00:05Z');

describe('buildRecordingFileName', () => {
	it('タイトル_動画ID_録画開始日時.拡張子 にする（日時は Asia/Tokyo）', () => {
		expect(
			buildRecordingFileName({
				title: '定期配信',
				videoId: VIDEO,
				startedAt: STARTED,
				extension: 'mp4',
			}),
		).toBe(`定期配信_${VIDEO}_20261220-180005.mp4`);
	});

	it('タイトルが無い・空白だけの場合は 動画ID_録画開始日時.拡張子 にする', () => {
		const expected = `${VIDEO}_20261220-180005.mkv`;
		for (const title of [null, '', '   ', '...']) {
			expect(
				buildRecordingFileName({ title, videoId: VIDEO, startedAt: STARTED, extension: 'mkv' }),
			).toBe(expected);
		}
	});

	it('タイトルの危険な文字を置き換える', () => {
		const name = buildRecordingFileName({
			title: '../../etc/passwd: "a"<b>|c?*‮',
			videoId: VIDEO,
			startedAt: STARTED,
			extension: 'mp4',
		});
		expect(name).not.toMatch(/[/\\:*?"<>|‮]/);
		expect(name.startsWith('.')).toBe(false);
		expect(name.endsWith(`_${VIDEO}_20261220-180005.mp4`)).toBe(true);
	});

	it('長いタイトルは文字の途中で切らずに上限バイト数へ収める', () => {
		const name = buildRecordingFileName({
			title: '🎤'.repeat(200),
			videoId: VIDEO,
			startedAt: STARTED,
			extension: 'mp4',
		});
		expect(utf8Length(name)).toBeLessThanOrEqual(MAX_FILE_NAME_BYTES);
		expect(name).toMatch(/^(🎤)+_dQw4w9WgXcQ_20261220-180005\.mp4$/u);
	});

	it('部分ファイルの拡張子（mp4.part）を扱える', () => {
		expect(
			buildRecordingFileName({
				title: null,
				videoId: VIDEO,
				startedAt: STARTED,
				extension: 'mp4.part',
			}),
		).toBe(`${VIDEO}_20261220-180005.mp4.part`);
	});

	it('不正な動画 ID・拡張子・日時を拒否する', () => {
		const base = { title: null, videoId: VIDEO, startedAt: STARTED, extension: 'mp4' };
		expect(() => buildRecordingFileName({ ...base, videoId: '../x' })).toThrow();
		expect(() => buildRecordingFileName({ ...base, extension: 'mp4/../../x' })).toThrow();
		expect(() => buildRecordingFileName({ ...base, startedAt: new Date('invalid') })).toThrow();
	});
});

describe('sanitizeFileNameComponent', () => {
	it('連続する空白を 1 つにし、前後の空白とドットを除く', () => {
		expect(sanitizeFileNameComponent('  .hidden \n  title . ')).toBe('hidden title');
	});

	it('Unicode を NFC に正規化する', () => {
		expect(sanitizeFileNameComponent('が')).toBe('が');
	});
});

describe('truncateUtf8', () => {
	it('バイト数の上限で切り、サロゲートペアを分割しない', () => {
		expect(truncateUtf8('あいう', 7)).toBe('あい');
		expect(truncateUtf8('🎤🎤', 5)).toBe('🎤');
		expect(truncateUtf8('abc', 0)).toBe('');
	});
});

describe('formatFileTimestamp', () => {
	it('日付をまたぐ時刻も Asia/Tokyo で表す', () => {
		expect(formatFileTimestamp(new Date('2026-12-31T15:30:00Z'))).toBe('20270101-003000');
	});
});

describe('withSequenceNumber', () => {
	it('拡張子の前に連番を付ける', () => {
		expect(withSequenceNumber('a_b.mp4', 1)).toBe('a_b.mp4');
		expect(withSequenceNumber('a_b.mp4', 2)).toBe('a_b_2.mp4');
		expect(withSequenceNumber('a_b.mp4.part', 3)).toBe('a_b_3.mp4.part');
	});
});

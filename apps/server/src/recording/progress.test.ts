import { describe, expect, it } from 'vitest';
import {
	formatBytes,
	formatProgress,
	parseProgressLine,
	YTDLP_PROGRESS_TEMPLATE,
} from './progress';

const line = (value: object | string) =>
	`[progress] ${typeof value === 'string' ? value : JSON.stringify(value)}`;

describe('YTDLP_PROGRESS_TEMPLATE', () => {
	it('ダウンロードの進捗を目印つきの JSON 1 行で出させる', () => {
		expect(YTDLP_PROGRESS_TEMPLATE.startsWith('download:[progress] {')).toBe(true);
		expect(YTDLP_PROGRESS_TEMPLATE).toContain(
			'"downloaded_bytes":%(progress.downloaded_bytes|null)j',
		);
	});

	it('値が無い項目も有効な JSON になるよう、すべての項目に既定値 null を付ける', () => {
		const fields = YTDLP_PROGRESS_TEMPLATE.match(/%\([^)]*\)j/g) ?? [];
		expect(fields.length).toBeGreaterThan(0);
		for (const field of fields) expect(field).toMatch(/\|null\)j$/);
	});

	it('保存先のパスを含む項目は出させない', () => {
		expect(YTDLP_PROGRESS_TEMPLATE).not.toMatch(/filename|tmpfilename|info_dict/);
	});
});

describe('parseProgressLine', () => {
	it('構造化した進捗行を解析する', () => {
		expect(
			parseProgressLine(
				line({
					status: 'downloading',
					downloaded_bytes: 1024,
					total_bytes: 4096,
					total_bytes_estimate: null,
					speed: 512,
					eta: 6,
					elapsed: 2,
					fragment_index: 3,
					fragment_count: 10,
				}),
			),
		).toEqual({
			status: 'downloading',
			downloadedBytes: 1024,
			totalBytes: 4096,
			totalIsEstimate: false,
			speed: 512,
			eta: 6,
			elapsed: 2,
			fragmentIndex: 3,
			fragmentCount: 10,
		});
	});

	it('確定値が無ければ推定の総バイト数を使う', () => {
		const parsed = parseProgressLine(line({ total_bytes: null, total_bytes_estimate: 2048 }));
		expect(parsed?.totalBytes).toBe(2048);
		expect(parsed?.totalIsEstimate).toBe(true);
	});

	it('値が無い項目（NA・null・負数・文字列）は不明として扱う', () => {
		const parsed = parseProgressLine(
			line({ status: 'NA', downloaded_bytes: 'NA', speed: null, eta: -1, elapsed: '3' }),
		);
		expect(parsed).toMatchObject({
			status: null,
			downloadedBytes: null,
			speed: null,
			eta: null,
			elapsed: null,
		});
	});

	it.each([
		'[download] 12.3% of 10.00MiB',
		'[progress] {壊れた JSON',
		'[progress] [1,2]',
		'[progress] null',
		'',
	])('解析できない行は null: %s', (value) => {
		expect(parseProgressLine(value)).toBeNull();
	});
});

describe('formatProgress', () => {
	it('割合・サイズ・速度・残り時間・断片を並べる', () => {
		const parsed = parseProgressLine(
			line({
				downloaded_bytes: 1024 * 1024,
				total_bytes: 4 * 1024 * 1024,
				speed: 512 * 1024,
				eta: 3725,
				fragment_index: 5,
				fragment_count: 100,
			}),
		);
		expect(parsed && formatProgress(parsed)).toBe(
			'25.0%（1.00 MiB / 4.00 MiB） · 512.00 KiB/s · 残り 1:02:05 · 断片 5/100',
		);
	});

	it('総バイト数が推定なら「約」を付け、断片数が不明なら ? にする', () => {
		const parsed = parseProgressLine(
			line({ downloaded_bytes: 512, total_bytes_estimate: 1024, fragment_index: 2 }),
		);
		expect(parsed && formatProgress(parsed)).toBe('50.0%（512 B / 約 1.00 KiB） · 断片 2/?');
	});

	it('推定の総量を超えたら割合を出さず、取得済みのサイズだけを出す', () => {
		const parsed = parseProgressLine(line({ downloaded_bytes: 2048, total_bytes_estimate: 1024 }));
		expect(parsed && formatProgress(parsed)).toBe('2.00 KiB');
	});

	it('1 KiB 未満の速度は整数に丸める', () => {
		const parsed = parseProgressLine(line({ speed: 123.456 }));
		expect(parsed && formatProgress(parsed)).toBe('123 B/s');
	});

	it('総バイト数が無ければ取得済みのサイズだけを出す', () => {
		const parsed = parseProgressLine(line({ downloaded_bytes: 2048, speed: 'NA' }));
		expect(parsed && formatProgress(parsed)).toBe('2.00 KiB');
	});

	it('表示できる値が無ければ null', () => {
		const parsed = parseProgressLine(line({ status: 'downloading' }));
		expect(parsed && formatProgress(parsed)).toBeNull();
	});
});

describe('formatBytes', () => {
	it.each([
		[0, '0 B'],
		[1023, '1023 B'],
		[1536, '1.50 KiB'],
		[5 * 1024 ** 3, '5.00 GiB'],
	])('%d → %s', (bytes, expected) => {
		expect(formatBytes(bytes)).toBe(expected);
	});
});

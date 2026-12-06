import { describe, expect, it } from 'vitest';
import { matchesTitleFilter, normalizeForMatch } from './title-filter';

const none = { includeKeywords: [], excludeKeywords: [] };

describe('normalizeForMatch', () => {
	it('NFKC で全角半角をそろえ、小文字にする', () => {
		expect(normalizeForMatch('ＡＢＣ１２３')).toBe('abc123');
		expect(normalizeForMatch('ｶﾗｵｹ')).toBe('カラオケ');
		expect(normalizeForMatch('Live')).toBe('live');
	});
});

describe('matchesTitleFilter', () => {
	it('キーワードの指定がなければすべて対象にする', () => {
		expect(matchesTitleFilter('雑談配信', none)).toBe(true);
		expect(matchesTitleFilter(null, none)).toBe(true);
	});

	it('含むキーワードのどれか 1 つに部分一致すれば対象にする', () => {
		const filter = { includeKeywords: ['歌枠', 'karaoke'], excludeKeywords: [] };
		expect(matchesTitleFilter('【歌枠】夜の配信', filter)).toBe(true);
		expect(matchesTitleFilter('Karaoke Night', filter)).toBe(true);
		expect(matchesTitleFilter('雑談', filter)).toBe(false);
	});

	it('大文字小文字と全角半角を区別しない', () => {
		const filter = { includeKeywords: ['ＫＡＲＡＯＫＥ', 'ｶﾗｵｹ'], excludeKeywords: [] };
		expect(matchesTitleFilter('karaoke', filter)).toBe(true);
		expect(matchesTitleFilter('カラオケ配信', filter)).toBe(true);
		expect(
			matchesTitleFilter('KaRaOkE', { includeKeywords: ['karaoke'], excludeKeywords: [] }),
		).toBe(true);
	});

	it('除外キーワードに一致すれば、含むキーワードに一致しても対象にしない', () => {
		const filter = { includeKeywords: ['歌枠'], excludeKeywords: ['切り抜き'] };
		expect(matchesTitleFilter('歌枠 切り抜き', filter)).toBe(false);
		expect(matchesTitleFilter('歌枠', filter)).toBe(true);
		expect(
			matchesTitleFilter('雑談 切り抜き', { includeKeywords: [], excludeKeywords: ['切り抜き'] }),
		).toBe(false);
	});

	it('正規表現として解釈しない（記号は文字として照合する）', () => {
		expect(matchesTitleFilter('Q&A 配信', { includeKeywords: ['.*'], excludeKeywords: [] })).toBe(
			false,
		);
		expect(matchesTitleFilter('a.*b', { includeKeywords: ['.*'], excludeKeywords: [] })).toBe(true);
		expect(matchesTitleFilter('[告知]', { includeKeywords: [], excludeKeywords: ['[告知]'] })).toBe(
			false,
		);
	});

	it('タイトルが取れないときは、含むキーワードの指定があれば対象にしない', () => {
		expect(matchesTitleFilter(null, { includeKeywords: ['歌枠'], excludeKeywords: [] })).toBe(
			false,
		);
	});

	it('空白だけのキーワードは無視する', () => {
		expect(matchesTitleFilter('雑談', { includeKeywords: ['  '], excludeKeywords: [' '] })).toBe(
			true,
		);
	});
});

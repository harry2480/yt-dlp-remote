/**
 * チャンネル監視のタイトルの絞り込み（要件定義 FR-014）。
 * - 部分一致で照合し、大文字小文字と全角半角を区別しない（NFKC で正規化し、小文字にそろえて比べる）
 * - 含むキーワードはどれか 1 つに一致すれば対象。指定がなければすべて対象
 * - 除外キーワードに一致するものは、含むキーワードに一致しても対象にしない
 * - 正規表現は使わない（キーワードの記号はすべて文字として扱う）
 */

type TitleFilter = {
	includeKeywords: readonly string[];
	excludeKeywords: readonly string[];
};

/** 照合用に正規化する。NFKC で全角半角をそろえ、小文字にして大文字小文字を区別しない */
export function normalizeForMatch(text: string): string {
	return text.normalize('NFKC').toLowerCase();
}

function normalizedKeywords(keywords: readonly string[]): string[] {
	return keywords.map((keyword) => normalizeForMatch(keyword).trim()).filter((k) => k !== '');
}

/** タイトルが録画の対象か。タイトルが取れない（null）ときは空文字として照合する */
export function matchesTitleFilter(title: string | null, filter: TitleFilter): boolean {
	const target = normalizeForMatch(title ?? '');
	const excluded = normalizedKeywords(filter.excludeKeywords);
	if (excluded.some((keyword) => target.includes(keyword))) return false;
	const included = normalizedKeywords(filter.includeKeywords);
	if (included.length === 0) return true;
	return included.some((keyword) => target.includes(keyword));
}

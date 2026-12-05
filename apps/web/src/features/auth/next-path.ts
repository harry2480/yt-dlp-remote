/** ログインの後に戻る先。同じオリジンの画面のパスだけを許す（オープンリダイレクトを防ぐ） */
export function safeNextPath(value: string | null | undefined): string {
	if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) {
		return '/';
	}
	if (value === '/login' || value.startsWith('/login?') || value.startsWith('/api/')) return '/';
	return value;
}

/** ログイン画面の URL。今いる画面を next に付ける */
export function loginPath(current: string): string {
	const next = safeNextPath(current);
	return next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`;
}

/**
 * ライト・ダークモードを OS の設定に追従させる（要件定義 §12.1）。
 * shadcn/ui のテーマは .dark クラスで切り替えるため、prefers-color-scheme に合わせて付け外しする。
 */

type ColorSchemeTarget = Pick<DOMTokenList, 'toggle'>;

export function applyColorScheme(classList: ColorSchemeTarget, dark: boolean): void {
	classList.toggle('dark', dark);
}

/** OS の設定を反映し、変わったら追従する。戻り値で監視をやめる */
export function watchColorScheme(
	root: HTMLElement = document.documentElement,
	media: MediaQueryList = window.matchMedia('(prefers-color-scheme: dark)'),
): () => void {
	applyColorScheme(root.classList, media.matches);
	const onChange = (event: MediaQueryListEvent) => applyColorScheme(root.classList, event.matches);
	media.addEventListener('change', onChange);
	return () => media.removeEventListener('change', onChange);
}

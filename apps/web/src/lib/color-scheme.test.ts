import { describe, expect, it } from 'vitest';
import { applyColorScheme, watchColorScheme } from './color-scheme';

function fakeClassList() {
	const classes = new Set<string>();
	return {
		classes,
		toggle(name: string, force?: boolean) {
			const on = force ?? !classes.has(name);
			if (on) classes.add(name);
			else classes.delete(name);
			return on;
		},
	};
}

describe('applyColorScheme', () => {
	it('ダークモードのときだけ dark クラスを付ける', () => {
		const list = fakeClassList();
		applyColorScheme(list, true);
		expect(list.classes.has('dark')).toBe(true);
		applyColorScheme(list, false);
		expect(list.classes.has('dark')).toBe(false);
	});
});

describe('watchColorScheme', () => {
	it('OS の設定の変化に追従し、解除すると追従をやめる', () => {
		const list = fakeClassList();
		let listener: ((event: { matches: boolean }) => void) | undefined;
		const media = {
			matches: false,
			addEventListener: (_: string, fn: (event: { matches: boolean }) => void) => {
				listener = fn;
			},
			removeEventListener: () => {
				listener = undefined;
			},
		};
		const stop = watchColorScheme(
			{ classList: list } as unknown as HTMLElement,
			media as unknown as MediaQueryList,
		);
		expect(list.classes.has('dark')).toBe(false);
		listener?.({ matches: true });
		expect(list.classes.has('dark')).toBe(true);
		stop();
		expect(listener).toBeUndefined();
	});
});

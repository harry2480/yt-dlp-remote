import { describe, expect, it } from 'vitest';
import { cn } from './utils';

describe('cn', () => {
	it('衝突する Tailwind クラスは後勝ちでまとめる', () => {
		expect(cn('p-2', false && 'hidden', 'p-4')).toBe('p-4');
	});

	it('独自の角丸トークンを同じグループとして扱う', () => {
		expect(cn('rounded-input', 'rounded-card')).toBe('rounded-card');
	});
});

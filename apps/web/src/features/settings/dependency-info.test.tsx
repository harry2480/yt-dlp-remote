import type { DependenciesResponse } from '@app/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DependencyList } from './dependency-info';

function data(overrides: Partial<DependenciesResponse> = {}): DependenciesResponse {
	return {
		items: [
			{
				name: 'yt-dlp',
				path: '/opt/homebrew/bin/yt-dlp',
				version: '2026.11.30',
				status: 'available',
				managedBy: 'homebrew',
				updateCommand: 'brew upgrade yt-dlp',
			},
			{
				name: 'ffmpeg',
				path: '/Users/me/bin/ffmpeg',
				version: null,
				status: 'unavailable',
				managedBy: 'other',
				updateCommand: null,
			},
			{
				name: 'ffprobe',
				path: null,
				version: null,
				status: 'not_configured',
				managedBy: null,
				updateCommand: null,
			},
		],
		checkedAt: '2026-12-05T10:00:00.000Z',
		updateAllowed: true,
		...overrides,
	};
}

describe('依存ツール情報', () => {
	it('バージョン・パス・実行できるかを表示し、Homebrew 管理なら brew での更新を案内する', () => {
		const html = renderToStaticMarkup(<DependencyList data={data()} />);
		expect(html).toContain('2026.11.30');
		expect(html).toContain('/opt/homebrew/bin/yt-dlp');
		expect(html).toContain('実行できます');
		expect(html).toContain('実行できません');
		expect(html).toContain('brew upgrade yt-dlp');
		expect(html).toContain('Homebrew 以外で入れたもの');
		expect(html).toContain('19:00:00');
	});

	it('録画中は更新しないよう警告し、更新の案内を出さない', () => {
		const html = renderToStaticMarkup(<DependencyList data={data({ updateAllowed: false })} />);
		expect(html).toContain('録画が終わるまで依存ツールを更新しないでください');
		expect(html).not.toContain('brew upgrade');
	});
});

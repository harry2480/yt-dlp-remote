import { describe, expect, it } from 'vitest';
import { toChannelResponse } from './channel-service';

const now = new Date('2026-12-06T00:00:00Z');
const row = {
	id: 'id-1',
	youtubeChannelId: 'UCabcdefghijklmnopqrstuv',
	name: '配信者',
	enabled: true,
	quality: '1080p' as const,
	includeKeywords: '["歌枠"]',
	excludeKeywords: '[]',
	lastCheckedAt: null,
	lastError: null,
	consecutiveErrors: 0,
	createdAt: now,
	updatedAt: now,
};

describe('toChannelResponse', () => {
	it('キーワードの JSON を配列に戻し、URL はチャンネル ID から組み立てる', () => {
		expect(toChannelResponse(row)).toEqual({
			id: 'id-1',
			youtubeChannelId: 'UCabcdefghijklmnopqrstuv',
			name: '配信者',
			url: 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv',
			enabled: true,
			quality: '1080p',
			includeKeywords: ['歌枠'],
			excludeKeywords: [],
			lastCheckedAt: null,
			lastError: null,
			consecutiveErrors: 0,
			createdAt: '2026-12-06T00:00:00.000Z',
			updatedAt: '2026-12-06T00:00:00.000Z',
		});
	});

	it('日時は UTC の ISO 8601 で返す', () => {
		const checked = new Date('2026-12-06T03:04:05Z');
		expect(toChannelResponse({ ...row, lastCheckedAt: checked }).lastCheckedAt).toBe(
			'2026-12-06T03:04:05.000Z',
		);
	});

	it('配列でない・文字列でない要素を含むキーワードは、文字列だけを返す', () => {
		expect(toChannelResponse({ ...row, includeKeywords: '{"a":1}' }).includeKeywords).toEqual([]);
		expect(toChannelResponse({ ...row, includeKeywords: '["a",1,null]' }).includeKeywords).toEqual([
			'a',
		]);
	});
});

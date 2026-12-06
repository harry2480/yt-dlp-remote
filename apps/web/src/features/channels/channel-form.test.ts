import type { ChannelResponse } from '@app/shared';
import { describe, expect, it } from 'vitest';
import {
	buildChannelCreate,
	buildChannelUpdate,
	type ChannelForm,
	channelToForm,
	emptyChannelForm,
	splitKeywords,
} from './channel-form';

const ID = 'UCabcdefghijklmnopqrstuv';

function form(overrides: Partial<ChannelForm> = {}): ChannelForm {
	return { ...emptyChannelForm('1080p'), channel: ID, name: '配信者', ...overrides };
}

describe('splitKeywords', () => {
	it('1 行に 1 つのキーワードとして扱い、空行と前後の空白を除く', () => {
		expect(splitKeywords(' 歌枠 \n\nゲーム、雑談\r\n')).toEqual(['歌枠', 'ゲーム、雑談']);
		expect(splitKeywords('')).toEqual([]);
	});
});

describe('buildChannelCreate', () => {
	it('チャンネル ID と各項目から本文を作る', () => {
		expect(
			buildChannelCreate(form({ includeKeywords: '歌枠\n歌枠', excludeKeywords: '切り抜き' })),
		).toEqual({
			ok: true,
			body: {
				youtubeChannelId: ID,
				name: '配信者',
				enabled: true,
				quality: '1080p',
				includeKeywords: ['歌枠'],
				excludeKeywords: ['切り抜き'],
			},
		});
	});

	it('チャンネルの URL からチャンネル ID を取り出す', () => {
		const built = buildChannelCreate(
			form({ channel: `https://www.youtube.com/channel/${ID}/live` }),
		);
		expect(built.ok && built.body.youtubeChannelId).toBe(ID);
	});

	it('@ハンドルや不正な ID、空の名前、長すぎるキーワードは受け付けない', () => {
		expect(buildChannelCreate(form({ channel: 'https://www.youtube.com/@handle' })).ok).toBe(false);
		expect(buildChannelCreate(form({ channel: 'UCabc' })).ok).toBe(false);
		expect(buildChannelCreate(form({ name: '  ' })).ok).toBe(false);
		expect(buildChannelCreate(form({ includeKeywords: 'a'.repeat(101) })).ok).toBe(false);
	});
});

describe('buildChannelUpdate', () => {
	const channel: ChannelResponse = {
		id: 'c1',
		youtubeChannelId: ID,
		name: '配信者',
		url: `https://www.youtube.com/channel/${ID}`,
		enabled: true,
		quality: '1080p',
		includeKeywords: ['歌枠'],
		excludeKeywords: [],
		lastCheckedAt: null,
		lastError: null,
		consecutiveErrors: 0,
		createdAt: '2026-12-06T00:00:00.000Z',
		updatedAt: '2026-12-06T00:00:00.000Z',
	};
	const initial = channelToForm(channel);

	it('変えた項目だけを送る', () => {
		expect(
			buildChannelUpdate({ ...initial, enabled: false, excludeKeywords: '告知\n' }, initial),
		).toEqual({ ok: true, body: { enabled: false, excludeKeywords: ['告知'] } });
	});

	it('空白や空行だけの違いは変更とみなさない', () => {
		expect(buildChannelUpdate({ ...initial, includeKeywords: ' 歌枠 \n\n' }, initial)).toEqual({
			ok: false,
			message: '変更された項目がありません',
		});
	});

	it('キーワードを空にできる', () => {
		expect(buildChannelUpdate({ ...initial, includeKeywords: '' }, initial)).toEqual({
			ok: true,
			body: { includeKeywords: [] },
		});
	});

	it('名前を空にはできない', () => {
		expect(buildChannelUpdate({ ...initial, name: '' }, initial).ok).toBe(false);
	});
});

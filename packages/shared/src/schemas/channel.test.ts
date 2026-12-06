import { describe, expect, it } from 'vitest';
import {
	channelPageUrl,
	createChannelRequestSchema,
	extractYouTubeChannelId,
	updateChannelRequestSchema,
} from './channel';
import { editableSettingSchemas, updateSettingsRequestSchema } from './settings';

const ID = 'UCabcdefghijklmnopqrstuv';

describe('extractYouTubeChannelId', () => {
	it.each([
		[ID, ID],
		[`  ${ID}  `, ID],
		['UC_x5XG1OV2P6uZZ5FSM9Ttw', 'UC_x5XG1OV2P6uZZ5FSM9Ttw'],
		[`https://www.youtube.com/channel/${ID}`, ID],
		[`https://youtube.com/channel/${ID}/live`, ID],
		[`https://m.youtube.com/channel/${ID}?si=abc`, ID],
	])('%s からチャンネル ID を取り出す', (input, expected) => {
		expect(extractYouTubeChannelId(input)).toBe(expected);
	});

	it.each([
		[''],
		['UCabc'],
		[`${ID}x`],
		['XXabcdefghijklmnopqrstuv'],
		['UCabcdefghijklmnopqrstu!'],
		['https://www.youtube.com/@handle'],
		[`https://evil.example.com/channel/${ID}`],
		[`https://www.youtube.com.evil.example/channel/${ID}`],
		[`ftp://www.youtube.com/channel/${ID}`],
		[`https://www.youtube.com/c/${ID}`],
	])('%s は受け付けない', (input) => {
		expect(extractYouTubeChannelId(input)).toBeNull();
	});
});

describe('channelPageUrl', () => {
	it('チャンネル ID から正規の URL を組み立てる', () => {
		expect(channelPageUrl(ID)).toBe(`https://www.youtube.com/channel/${ID}`);
	});
});

describe('createChannelRequestSchema', () => {
	it('省略した項目に既定値を入れる', () => {
		expect(createChannelRequestSchema.parse({ youtubeChannelId: ID, name: ' 名前 ' })).toEqual({
			youtubeChannelId: ID,
			name: '名前',
			enabled: true,
			quality: '1080p',
			includeKeywords: [],
			excludeKeywords: [],
		});
	});

	it('キーワードの前後の空白・空・重複を除く', () => {
		const parsed = createChannelRequestSchema.parse({
			youtubeChannelId: ID,
			name: 'x',
			includeKeywords: [' 歌枠 ', '', '歌枠', 'ゲーム'],
			excludeKeywords: ['  '],
		});
		expect(parsed.includeKeywords).toEqual(['歌枠', 'ゲーム']);
		expect(parsed.excludeKeywords).toEqual([]);
	});

	it('長さと件数は空白・空・重複を除いた後で数える', () => {
		const parsed = createChannelRequestSchema.parse({
			youtubeChannelId: ID,
			name: 'x',
			includeKeywords: [` ${'a'.repeat(100)} `],
			excludeKeywords: [...Array.from({ length: 50 }, (_, i) => `k${i}`), 'k0', ''],
		});
		expect(parsed.includeKeywords).toEqual(['a'.repeat(100)]);
		expect(parsed.excludeKeywords).toHaveLength(50);
	});

	it.each([
		[{ name: 'x' }],
		[{ youtubeChannelId: 'UCabc', name: 'x' }],
		[{ youtubeChannelId: `https://www.youtube.com/channel/${ID}`, name: 'x' }],
		[{ youtubeChannelId: ID, name: '' }],
		[{ youtubeChannelId: ID, name: '   ' }],
		[{ youtubeChannelId: ID, name: 'x'.repeat(101) }],
		[{ youtubeChannelId: ID, name: 'x', quality: '4320p' }],
		[{ youtubeChannelId: ID, name: 'x', includeKeywords: ['a'.repeat(101)] }],
		[
			{
				youtubeChannelId: ID,
				name: 'x',
				includeKeywords: Array.from({ length: 51 }, (_, i) => `k${i}`),
			},
		],
		[{ youtubeChannelId: ID, name: 'x', excludeKeywords: 'a' }],
		[{ youtubeChannelId: ID, name: 'x', unknown: true }],
	])('不正な入力 %o を拒否する', (input) => {
		expect(createChannelRequestSchema.safeParse(input).success).toBe(false);
	});
});

describe('updateChannelRequestSchema', () => {
	it('変更する項目だけを受け付ける', () => {
		expect(updateChannelRequestSchema.parse({ enabled: false })).toEqual({ enabled: false });
	});

	it('空の変更・チャンネル ID の変更・未知の項目は拒否する', () => {
		expect(updateChannelRequestSchema.safeParse({}).success).toBe(false);
		expect(updateChannelRequestSchema.safeParse({ youtubeChannelId: ID }).success).toBe(false);
		expect(updateChannelRequestSchema.safeParse({ foo: 1 }).success).toBe(false);
	});
});

describe('channel_check_interval（§19）', () => {
	it('既定は 5 分、下限は 3 分', () => {
		expect(editableSettingSchemas.channel_check_interval.safeParse(180).success).toBe(true);
		expect(editableSettingSchemas.channel_check_interval.safeParse(179).success).toBe(false);
		expect(updateSettingsRequestSchema.safeParse({ channel_check_interval: 120 }).success).toBe(
			false,
		);
		expect(updateSettingsRequestSchema.safeParse({ channel_check_interval: 3600 }).success).toBe(
			true,
		);
		expect(updateSettingsRequestSchema.safeParse({ channel_check_interval: 3601 }).success).toBe(
			false,
		);
	});
});

import { describe, expect, it } from 'vitest';
import { createRecordingRequestSchema } from './recording';

describe('createRecordingRequestSchema', () => {
	it('省略した項目に既定値を入れる', () => {
		expect(createRecordingRequestSchema.parse({ url: 'https://youtu.be/dQw4w9WgXcQ' })).toEqual({
			url: 'https://youtu.be/dQw4w9WgXcQ',
			quality: '1080p',
			liveFromStart: true,
			waitForLive: true,
			endCondition: { type: 'stream_end' },
			notificationEnabled: false,
		});
	});

	it('§11.6 のリクエスト例を受け付ける', () => {
		expect(
			createRecordingRequestSchema.safeParse({
				url: 'https://www.youtube.com/watch?v=VIDEO_ID',
				quality: '1080p',
				liveFromStart: true,
				waitForLive: true,
				endCondition: { type: 'stream_end' },
			}).success,
		).toBe(true);
	});

	it.each([
		[{}],
		[{ url: '' }],
		[{ url: 'x', quality: '4320p' }],
		[{ url: 'x', endCondition: { type: 'duration', durationSeconds: 0 } }],
		[{ url: 'x', endCondition: { type: 'duration', durationSeconds: 86_401 } }],
		[{ url: 'x', endCondition: { type: 'end_at', endAt: '2026-12-20 18:00' } }],
		[{ url: 'x', endCondition: { type: 'other' } }],
		[{ url: 'x'.repeat(2049) }],
	])('不正な入力 %o を拒否する', (input) => {
		expect(createRecordingRequestSchema.safeParse(input).success).toBe(false);
	});
});

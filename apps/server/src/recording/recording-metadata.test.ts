import { describe, expect, it } from 'vitest';
import { recordingMetadataPatch, settleWithin } from './recording-metadata';

const FETCHED = {
	title: '配信タイトル',
	channelName: 'チャンネル',
	thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
};
const EMPTY = { title: null, channelName: null, thumbnailUrl: null };

describe('recordingMetadataPatch', () => {
	it('タイトルが無ければ、取得したタイトル・チャンネル名・サムネイルを返す', () => {
		expect(recordingMetadataPatch(EMPTY, FETCHED)).toEqual(FETCHED);
	});

	it('取得できなければ何も更新しない', () => {
		expect(recordingMetadataPatch(EMPTY, null)).toBeNull();
	});

	it('タイトルがすでにある行は上書きしない', () => {
		expect(
			recordingMetadataPatch({ title: '既存', channelName: null, thumbnailUrl: null }, FETCHED),
		).toBeNull();
	});

	it('タイトルが無くても、すでにあるチャンネル名とサムネイルは残す', () => {
		expect(
			recordingMetadataPatch(
				{
					title: null,
					channelName: '既存のチャンネル',
					thumbnailUrl: 'https://example.test/a.jpg',
				},
				FETCHED,
			),
		).toEqual({
			title: '配信タイトル',
			channelName: '既存のチャンネル',
			thumbnailUrl: 'https://example.test/a.jpg',
		});
	});
});

describe('settleWithin', () => {
	it('上限時間内に終われば true を返す（失敗で終わった場合も含む）', async () => {
		await expect(settleWithin(Promise.resolve(), 1_000)).resolves.toBe(true);
		await expect(settleWithin(Promise.reject(new Error('x')), 1_000)).resolves.toBe(true);
	});

	it('上限時間を過ぎたら待つのをやめて false を返す', async () => {
		await expect(settleWithin(new Promise(() => {}), 20)).resolves.toBe(false);
	});

	it('中断されたら待つのをやめて false を返す', async () => {
		const controller = new AbortController();
		const waiting = settleWithin(new Promise(() => {}), 60_000, controller.signal);
		controller.abort();
		await expect(waiting).resolves.toBe(false);
		await expect(settleWithin(new Promise(() => {}), 60_000, controller.signal)).resolves.toBe(
			false,
		);
	});
});

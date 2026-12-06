import { SERVER_EVENT_TYPES } from '@app/shared';
import { describe, expect, it } from 'vitest';
import {
	DEPENDENCIES_KEY,
	eventEffect,
	RECORDINGS_KEY,
	SCHEDULES_KEY,
	STORAGE_KEY,
	SYSTEM_KEY,
} from './event-effects';

describe('eventEffect', () => {
	it('録画の状態変化で録画・システム・依存ツールの情報を取り直す', () => {
		// 依存ツールの更新してよいか（updateAllowed）は録画の開始・終了で変わる
		expect(eventEffect('recording.started', { recordingId: 'r1', status: 'recording' })).toEqual({
			invalidate: [RECORDINGS_KEY, SYSTEM_KEY, DEPENDENCIES_KEY],
		});
	});

	it('保護の変更・自動削除で送られる recording.completed でも、録画の一覧・詳細を取り直す', () => {
		// 詳細のクエリキーは RECORDINGS_KEY から始まるため、一覧と一緒に無効化される
		expect(
			eventEffect('recording.completed', { recordingId: 'r1', status: 'completed' }).invalidate,
		).toContainEqual(RECORDINGS_KEY);
	});

	it('録画の情報の更新（タイトルの取得など）では、録画の一覧・詳細だけを取り直し、進捗は消さない', () => {
		expect(eventEffect('recording.updated', { recordingId: 'r1', status: 'recording' })).toEqual({
			invalidate: [RECORDINGS_KEY],
		});
	});

	it('録画が終わったら進捗の表示を消す', () => {
		for (const type of ['recording.completed', 'recording.failed']) {
			expect(eventEffect(type, { recordingId: 'r1', status: 'failed' }).progress).toEqual({
				recordingId: 'r1',
				message: null,
			});
		}
	});

	it('進捗は API を取り直さず、進捗行だけを反映する', () => {
		expect(
			eventEffect('recording.progress', { recordingId: 'r1', message: '[download] 10 MiB' }),
		).toEqual({
			invalidate: [],
			progress: { recordingId: 'r1', message: '[download] 10 MiB' },
		});
		expect(eventEffect('recording.progress', { message: 'x' })).toEqual({ invalidate: [] });
	});

	it('予約・容量警告はそれぞれの情報を取り直す', () => {
		expect(eventEffect('schedule.dispatched', { scheduleId: 's1' }).invalidate).toEqual([
			SCHEDULES_KEY,
		]);
		expect(eventEffect('system.storage_warning', {}).invalidate).toEqual([STORAGE_KEY]);
		expect(eventEffect('system.status', {}).invalidate).toEqual([SYSTEM_KEY]);
	});

	it('すべてのイベント種別を扱える（不正なデータでも例外を出さない）', () => {
		for (const type of SERVER_EVENT_TYPES) {
			expect(() => eventEffect(type, null)).not.toThrow();
		}
	});
});

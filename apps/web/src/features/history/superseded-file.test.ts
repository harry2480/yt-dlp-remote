import type { RecordingFileResponse } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { coveringFinalFile } from './superseded-file';

/** 再試行で配信の最初から取り直したとき、前の試行の動画が後の録画に含まれるかの判定（要件定義 §7.6） */

function file(overrides: Partial<RecordingFileResponse> = {}): RecordingFileResponse {
	return {
		id: 'file-1',
		attemptId: 'attempt-1',
		fileName: '配信_abcdefghijk_20261208-223234.mkv',
		directory: 'partial',
		fileType: 'video',
		containerFormat: 'mkv',
		fileSize: 92_858_928,
		durationSeconds: 352,
		verificationStatus: 'verified',
		availabilityStatus: 'available',
		playable: false,
		createdAt: '2026-12-08T13:37:00.000Z',
		updatedAt: '2026-12-08T13:37:00.000Z',
		...overrides,
	};
}

const earlier = file();
const final = file({ id: 'file-2', attemptId: 'attempt-2', directory: 'recordings' });

function recording(files: RecordingFileResponse[], overrides = {}) {
	return { status: 'completed' as const, liveFromStart: true, files, ...overrides };
}

describe('coveringFinalFile', () => {
	it('最後の試行の録画が前の試行の動画以上の長さなら、それを返す', () => {
		expect(coveringFinalFile(recording([earlier, final]), earlier)).toBe(final);
		const longer = { ...final, durationSeconds: 400 };
		expect(coveringFinalFile(recording([earlier, longer]), earlier)).toBe(longer);
	});

	it('最後の試行の録画のほうが短ければ、重なるとはみなさない', () => {
		const shorter = { ...final, durationSeconds: 300 };
		expect(coveringFinalFile(recording([earlier, shorter]), earlier)).toBeNull();
	});

	it('配信の最初から取らない録画や、完了していない録画では知らせない', () => {
		expect(
			coveringFinalFile(recording([earlier, final], { liveFromStart: false }), earlier),
		).toBeNull();
		expect(
			coveringFinalFile(recording([earlier, final], { status: 'failed' }), earlier),
		).toBeNull();
	});

	it('どちらかが未検証・削除済みなら知らせない', () => {
		const unverified = { ...final, verificationStatus: 'failed' };
		expect(coveringFinalFile(recording([earlier, unverified]), earlier)).toBeNull();
		const deleted = { ...earlier, availabilityStatus: 'deleted' };
		expect(coveringFinalFile(recording([deleted, final]), deleted)).toBeNull();
	});

	it('recordings/ の録画自身や、同じ試行のファイルには知らせない', () => {
		expect(coveringFinalFile(recording([earlier, final]), final)).toBeNull();
		const sameAttempt = { ...final, attemptId: 'attempt-1' };
		expect(coveringFinalFile(recording([earlier, sameAttempt]), earlier)).toBeNull();
	});
});

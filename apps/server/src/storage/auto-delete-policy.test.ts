import type { RecordingStatus } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { autoDeleteCutoff, decideAutoDelete } from './auto-delete-policy';

const ROOT = '/data/storage';
const NOW = new Date('2026-12-31T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1_000;

function recording(
	overrides: Partial<{ status: RecordingStatus; protected: boolean; finishedAt: Date | null }> = {},
) {
	return {
		status: 'completed' as RecordingStatus,
		protected: false,
		finishedAt: new Date(NOW.getTime() - 31 * DAY_MS),
		...overrides,
	};
}

function file(
	id: string,
	overrides: Partial<{
		filePath: string;
		fileType: string;
		verificationStatus: string;
		availabilityStatus: string;
	}> = {},
) {
	return {
		id,
		filePath: `${ROOT}/recordings/${id}.mp4`,
		fileType: 'video',
		verificationStatus: 'verified',
		availabilityStatus: 'available',
		...overrides,
	};
}

function decide(
	rec: ReturnType<typeof recording>,
	files: ReturnType<typeof file>[],
	retentionDays = 30,
) {
	return decideAutoDelete({ recording: rec, files, storageRoot: ROOT, now: NOW, retentionDays });
}

describe('autoDeleteCutoff', () => {
	it('今から保持日数を引いた日時を返す', () => {
		expect(autoDeleteCutoff(NOW, 30)).toEqual(new Date('2026-12-01T00:00:00Z'));
	});
});

describe('decideAutoDelete', () => {
	it('保持日数を過ぎた完了録画の、recordings/ にある動画を対象にする', () => {
		expect(decide(recording(), [file('a'), file('b')])).toEqual({
			eligible: true,
			fileIds: ['a', 'b'],
		});
	});

	it('終了日時からちょうど保持日数が経ったものは対象にし、それより新しいものは対象にしない', () => {
		const exactly = recording({ finishedAt: new Date(NOW.getTime() - 30 * DAY_MS) });
		expect(decide(exactly, [file('a')]).eligible).toBe(true);
		const newer = recording({ finishedAt: new Date(NOW.getTime() - 30 * DAY_MS + 1) });
		expect(decide(newer, [file('a')])).toEqual({
			eligible: false,
			reason: 'retention_not_passed',
		});
	});

	it('保持日数の設定に従う', () => {
		const rec = recording({ finishedAt: new Date(NOW.getTime() - 8 * DAY_MS) });
		expect(decide(rec, [file('a')], 7).eligible).toBe(true);
		expect(decide(rec, [file('a')], 30).eligible).toBe(false);
	});

	it.each([
		'partial',
		'interrupted',
		'failed',
		'cancelled',
		'missed',
		'queued',
		'waiting',
		'starting',
		'recording',
		'retrying',
		'stopping',
		'processing',
	] as const)('completed 以外（%s）は対象にしない', (status) => {
		expect(decide(recording({ status }), [file('a')])).toEqual({
			eligible: false,
			reason: 'not_completed',
		});
	});

	it('保護を付けた録画は対象にしない', () => {
		expect(decide(recording({ protected: true }), [file('a')])).toEqual({
			eligible: false,
			reason: 'protected',
		});
	});

	it('終了日時の無い録画は対象にしない', () => {
		expect(decide(recording({ finishedAt: null }), [file('a')])).toEqual({
			eligible: false,
			reason: 'not_finished',
		});
	});

	it('検証に失敗したファイルを 1 つでも持つ録画は、どのファイルも対象にしない', () => {
		const files = [file('a'), file('b', { verificationStatus: 'failed' })];
		expect(decide(recording(), files)).toEqual({
			eligible: false,
			reason: 'verification_failed',
		});
	});

	it('削除済みのファイルの検証失敗は数えない', () => {
		const files = [
			file('a'),
			file('b', { verificationStatus: 'failed', availabilityStatus: 'deleted' }),
		];
		expect(decide(recording(), files)).toEqual({ eligible: true, fileIds: ['a'] });
	});

	it('未検証（unverified）の動画は対象にする', () => {
		expect(decide(recording(), [file('a', { verificationStatus: 'unverified' })]).eligible).toBe(
			true,
		);
	});

	it('部分ファイル・partial/・temporary/・保存先の外のファイルは対象にしない', () => {
		const files = [
			file('keep'),
			file('part', { fileType: 'partial', filePath: `${ROOT}/recordings/x.mp4.part` }),
			file('in-partial', { filePath: `${ROOT}/partial/x.mp4` }),
			file('in-temporary', { filePath: `${ROOT}/temporary/rec/x.mp4` }),
			file('outside', { filePath: '/etc/passwd' }),
			file('traversal', { filePath: `${ROOT}/recordings/../partial/y.mp4` }),
			file('root-itself', { filePath: `${ROOT}/recordings` }),
		];
		expect(decide(recording(), files)).toEqual({ eligible: true, fileIds: ['keep'] });
	});

	it('見つからない（missing）・削除済みのファイルは対象にしない', () => {
		const files = [
			file('missing', { availabilityStatus: 'missing' }),
			file('deleted', { availabilityStatus: 'deleted' }),
		];
		expect(decide(recording(), files)).toEqual({
			eligible: false,
			reason: 'no_deletable_files',
		});
	});

	it('ファイルの無い録画は対象にしない', () => {
		expect(decide(recording(), [])).toEqual({ eligible: false, reason: 'no_deletable_files' });
	});
});

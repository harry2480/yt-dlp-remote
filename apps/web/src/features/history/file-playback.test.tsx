import type { RecordingFileResponse } from '@app/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FilePlayback, fileUrl, isServableFile } from './file-playback';

function file(overrides: Partial<RecordingFileResponse> = {}): RecordingFileResponse {
	return {
		id: 'f1',
		attemptId: null,
		fileName: 'a.mp4',
		directory: 'recordings',
		fileType: 'video',
		containerFormat: 'mp4',
		fileSize: 100,
		durationSeconds: null,
		verificationStatus: 'unverified',
		availabilityStatus: 'available',
		playable: true,
		createdAt: '2026-12-05T00:00:00.000Z',
		updatedAt: '2026-12-05T00:00:00.000Z',
		...overrides,
	};
}

describe('isServableFile', () => {
	it('終了した録画の、保存先にある動画だけを対象にする', () => {
		expect(isServableFile(file(), false)).toBe(true);
		expect(isServableFile(file({ directory: 'partial' }), false)).toBe(true);
		expect(isServableFile(file(), true)).toBe(false);
		expect(isServableFile(file({ directory: 'temporary/x' }), false)).toBe(false);
		expect(isServableFile(file({ directory: null }), false)).toBe(false);
		expect(isServableFile(file({ fileType: 'partial' }), false)).toBe(false);
		expect(isServableFile(file({ availabilityStatus: 'missing' }), false)).toBe(false);
	});
});

describe('FilePlayback', () => {
	it('再生できる形式なら再生のボタンを出す', () => {
		const html = renderToStaticMarkup(
			<FilePlayback recordingId="r1" file={file()} recordingActive={false} />,
		);
		expect(html).toContain('再生');
		expect(html).not.toContain('再生できません');
		expect(html).toContain('href="/api/v1/recordings/r1/files/f1/download"');
	});

	it('再生できない形式は、ダウンロードか Mac 上での再生を案内する', () => {
		const html = renderToStaticMarkup(
			<FilePlayback
				recordingId="r1"
				file={file({ containerFormat: 'mkv', playable: false })}
				recordingActive={false}
			/>,
		);
		expect(html).toContain('ブラウザで再生できません');
		expect(html).toContain('Mac 上で再生');
		expect(html).not.toContain('<button');
		// 再生できない形式もダウンロードはできる
		expect(html).toContain('href="/api/v1/recordings/r1/files/f1/download"');
	});

	it('録画中は何も出さない', () => {
		expect(
			renderToStaticMarkup(<FilePlayback recordingId="r1" file={file()} recordingActive />),
		).toBe('');
	});
});

describe('fileUrl', () => {
	it('ファイル ID を経由した URL を作る', () => {
		expect(fileUrl('r1', 'f1', 'video')).toBe('/api/v1/recordings/r1/files/f1/video');
	});
});

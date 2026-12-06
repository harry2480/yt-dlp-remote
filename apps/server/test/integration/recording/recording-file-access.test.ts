import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RecordingStatus } from '@app/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { createApiToken } from '../../../src/auth/api-token';
import { recordingFiles, recordings } from '../../../src/database/schema';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { ensureStorageLayout } from '../../../src/storage/layout';
import { authenticatedHeaders } from '../../helpers/auth';
import { createTempDatabase } from '../../helpers/temp-database';

/** 0〜99 のバイト列。範囲の切り出しを中身で確かめる */
const CONTENT = Buffer.from(Array.from({ length: 100 }, (_, i) => i));

describe('録画ファイルの再生 API（Range Request）', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let root: string;
	const logger = createLogger({ destination: createMemoryStream().stream });

	beforeEach(() => {
		t = createTempDatabase();
		root = path.join(t.dir, 'storage');
		ensureStorageLayout(root);
	});

	afterEach(() => {
		t.dispose();
	});

	function setup() {
		return createApp({ db: t.db, logger, storageRoot: root });
	}

	let sequence = 0;

	function insertRecording(status: RecordingStatus = 'completed'): string {
		const id = randomUUID();
		// 未終了の録画は動画 ID が重ならないようにする（DB の一意制約）
		sequence += 1;
		const videoId = `fileAccess${sequence % 10}`;
		const now = new Date();
		t.db
			.insert(recordings)
			.values({
				id,
				videoId,
				sourceUrl: `https://www.youtube.com/watch?v=${videoId}`,
				title: '配信',
				status,
				requestedQuality: '1080p',
				liveFromStart: true,
				waitForLive: false,
				endType: 'stream_end',
				notificationEnabled: false,
				requestedAt: now,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		return id;
	}

	function insertFile(
		recordingId: string,
		options: {
			directory?: string;
			name?: string;
			filePath?: string;
			fileType?: string;
			containerFormat?: string;
			videoCodec?: string | null;
			availabilityStatus?: string;
		} = {},
	): { id: string; filePath: string } {
		const id = randomUUID();
		const name = options.name ?? `${id}.mp4`;
		const filePath = options.filePath ?? path.join(root, options.directory ?? 'recordings', name);
		if (!options.filePath) {
			mkdirSync(path.dirname(filePath), { recursive: true });
			writeFileSync(filePath, CONTENT);
		}
		const now = new Date();
		t.db
			.insert(recordingFiles)
			.values({
				id,
				recordingId,
				filePath,
				fileType: options.fileType ?? 'video',
				containerFormat: options.containerFormat ?? 'mp4',
				videoCodec: options.videoCodec ?? null,
				fileSize: CONTENT.length,
				verificationStatus: 'unverified',
				availabilityStatus: options.availabilityStatus ?? 'available',
				createdAt: now,
				updatedAt: now,
			})
			.run();
		return { id, filePath };
	}

	function request(url: string, init: { range?: string; method?: string } = {}) {
		return setup().request(url, {
			method: init.method ?? 'GET',
			headers: {
				...authenticatedHeaders(t.db),
				...(init.range ? { Range: init.range } : {}),
			},
		});
	}

	function videoUrl(recordingId: string, fileId: string) {
		return `/api/v1/recordings/${recordingId}/files/${fileId}/video`;
	}

	it('Range が無ければ全体を 200 で返し、範囲の指定に対応することを知らせる', async () => {
		const id = insertRecording();
		const file = insertFile(id);
		const res = await request(videoUrl(id, file.id));
		expect(res.status).toBe(200);
		expect(res.headers.get('Accept-Ranges')).toBe('bytes');
		expect(res.headers.get('Content-Type')).toBe('video/mp4');
		expect(res.headers.get('Content-Length')).toBe('100');
		expect(res.headers.get('Content-Disposition')).toMatch(/^inline; /);
		// 動画の配信は API の既定（no-store）ではなく、個別の値を使う
		expect(res.headers.get('Cache-Control')).toBe('private, no-cache');
		expect(Buffer.from(await res.arrayBuffer())).toEqual(CONTENT);
	});

	it('Range で指定した範囲を 206 で返す（シーク）', async () => {
		const id = insertRecording();
		const file = insertFile(id);
		const middle = await request(videoUrl(id, file.id), { range: 'bytes=10-19' });
		expect(middle.status).toBe(206);
		expect(middle.headers.get('Content-Range')).toBe('bytes 10-19/100');
		expect(middle.headers.get('Content-Length')).toBe('10');
		expect(Buffer.from(await middle.arrayBuffer())).toEqual(CONTENT.subarray(10, 20));

		const open = await request(videoUrl(id, file.id), { range: 'bytes=95-' });
		expect(open.status).toBe(206);
		expect(open.headers.get('Content-Range')).toBe('bytes 95-99/100');
		expect(Buffer.from(await open.arrayBuffer())).toEqual(CONTENT.subarray(95));

		const suffix = await request(videoUrl(id, file.id), { range: 'bytes=-3' });
		expect(suffix.status).toBe(206);
		expect(Buffer.from(await suffix.arrayBuffer())).toEqual(CONTENT.subarray(97));
	});

	it('ファイルの外を指す範囲は 416 を返す', async () => {
		const id = insertRecording();
		const file = insertFile(id);
		const res = await request(videoUrl(id, file.id), { range: 'bytes=100-' });
		expect(res.status).toBe(416);
		expect(res.headers.get('Content-Range')).toBe('bytes */100');
	});

	it('HEAD では中身を返さずに大きさだけを返す', async () => {
		const id = insertRecording();
		const file = insertFile(id);
		const res = await request(videoUrl(id, file.id), { method: 'HEAD' });
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Length')).toBe('100');
		expect((await res.arrayBuffer()).byteLength).toBe(0);
	});

	it('録画中・後処理中の録画のファイルは再生しない', async () => {
		for (const status of ['recording', 'processing'] as const) {
			const id = insertRecording(status);
			const file = insertFile(id, { directory: 'partial' });
			const res = await request(videoUrl(id, file.id));
			expect(res.status).toBe(409);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
				'RECORDING_ACTIVE',
			);
		}
	});

	it('ブラウザで再生できない形式は 415 で断り、案内を返す', async () => {
		const id = insertRecording();
		const mkv = insertFile(id, { name: 'a.mkv', containerFormat: 'mkv' });
		const codec = insertFile(id, { videoCodec: 'mpeg2video' });
		for (const file of [mkv, codec]) {
			const res = await request(videoUrl(id, file.id));
			expect(res.status).toBe(415);
			expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
				'UNSUPPORTED_MEDIA',
			);
		}
	});

	it('部分ファイル（.part）・削除済み・他の録画のファイル・存在しないファイルは返さない', async () => {
		const id = insertRecording('failed');
		const other = insertRecording();
		const part = insertFile(id, { directory: 'partial', name: 'a.mp4.part', fileType: 'partial' });
		const deleted = insertFile(id, { availabilityStatus: 'deleted' });
		const otherFile = insertFile(other);
		const gone = insertFile(id);
		rmSync(gone.filePath);
		expect((await request(videoUrl(id, part.id))).status).toBe(403);
		expect((await request(videoUrl(id, deleted.id))).status).toBe(404);
		expect((await request(videoUrl(id, otherFile.id))).status).toBe(404);
		const missing = await request(videoUrl(id, gone.id));
		expect(missing.status).toBe(404);
		expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('FILE_MISSING');
	});

	it('一時ディレクトリ・保存先の外・シンボリックリンクのファイルは返さない', async () => {
		const id = insertRecording('failed');
		const temporary = insertFile(id, { directory: path.join('temporary', id, 'attempt-1') });

		const outside = path.join(t.dir, 'outside.mp4');
		writeFileSync(outside, CONTENT);
		const outsideFile = insertFile(id, { filePath: outside });

		const link = path.join(root, 'recordings', 'link.mp4');
		symlinkSync(outside, link);
		const linkFile = insertFile(id, { filePath: link });

		// 許可ディレクトリの中から外を指すリンク（中を指すように見えても辿らない）
		const inner = path.join(root, 'recordings', 'inner.mp4');
		writeFileSync(inner, CONTENT);
		const innerLink = path.join(root, 'recordings', 'inner-link.mp4');
		symlinkSync(inner, innerLink);
		const innerLinkFile = insertFile(id, { filePath: innerLink });

		const traversal = insertFile(id, { filePath: `${root}/recordings/../../outside.mp4` });

		for (const file of [temporary, outsideFile, linkFile, innerLinkFile, traversal]) {
			const res = await request(videoUrl(id, file.id));
			expect(res.status).toBe(403);
		}
	});

	it('空のファイルは中身の無い 200 を返す', async () => {
		const id = insertRecording();
		const file = insertFile(id);
		writeFileSync(file.filePath, Buffer.alloc(0));
		const res = await request(videoUrl(id, file.id));
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Length')).toBe('0');
		expect((await res.arrayBuffer()).byteLength).toBe(0);
	});

	it('保存先の外のファイルへのハードリンクは返さない', async () => {
		const id = insertRecording();
		const outside = path.join(t.dir, 'secret.mp4');
		writeFileSync(outside, CONTENT);
		const hardlink = path.join(root, 'recordings', 'hardlink.mp4');
		linkSync(outside, hardlink);
		const file = insertFile(id, { filePath: hardlink });
		expect((await request(videoUrl(id, file.id))).status).toBe(403);
	});

	it('API トークンでは使えない（セッションだけ）', async () => {
		const id = insertRecording();
		const file = insertFile(id);
		const { token } = createApiToken(t.db, {
			name: 'test',
			scopes: ['recordings:read'],
			expiresInDays: 30,
		});
		const res = await setup().request(videoUrl(id, file.id), {
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(res.status).toBe(403);
	});

	it('ログインしていなければ返さない', async () => {
		const id = insertRecording();
		const file = insertFile(id);
		const res = await setup().request(videoUrl(id, file.id));
		expect(res.status).toBe(401);
	});

	it('録画詳細の応答で、ブラウザで再生できるかを知らせる', async () => {
		const id = insertRecording();
		const mp4 = insertFile(id);
		const mkv = insertFile(id, { name: 'a.mkv', containerFormat: 'mkv' });
		const res = await request(`/api/v1/recordings/${id}`);
		const body = (await res.json()) as { files: { id: string; playable: boolean }[] };
		expect(body.files.find((f) => f.id === mp4.id)?.playable).toBe(true);
		expect(body.files.find((f) => f.id === mkv.id)?.playable).toBe(false);
	});

	describe('ダウンロード（GET /recordings/:id/files/:fileId/download）', () => {
		function downloadUrl(recordingId: string, fileId: string) {
			return `/api/v1/recordings/${recordingId}/files/${fileId}/download`;
		}

		it('完成ファイルを attachment で返し、日本語のファイル名も渡す', async () => {
			const id = insertRecording();
			const file = insertFile(id, { name: '配信 "テスト".mp4' });
			const res = await request(downloadUrl(id, file.id));
			expect(res.status).toBe(200);
			const disposition = res.headers.get('Content-Disposition') ?? '';
			expect(disposition).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
			expect(disposition).toContain(encodeURIComponent('配信'));
			expect(disposition).not.toMatch(/[\r\n]/);
			expect(Buffer.from(await res.arrayBuffer())).toEqual(CONTENT);
		});

		it('ブラウザで再生できない形式もダウンロードでき、範囲を指定して再開できる', async () => {
			const id = insertRecording();
			const file = insertFile(id, { name: 'a.mkv', containerFormat: 'mkv' });
			const res = await request(downloadUrl(id, file.id), { range: 'bytes=50-' });
			expect(res.status).toBe(206);
			expect(res.headers.get('Content-Type')).toBe('video/x-matroska');
			expect(Buffer.from(await res.arrayBuffer())).toEqual(CONTENT.subarray(50));
		});

		it('録画中・後処理中の録画のファイルはダウンロードできない', async () => {
			for (const status of ['recording', 'stopping', 'processing'] as const) {
				const id = insertRecording(status);
				const file = insertFile(id, { directory: 'partial' });
				const res = await request(downloadUrl(id, file.id));
				expect(res.status).toBe(409);
			}
		});

		it('API トークン・未ログインでは使えない（セッションだけ）', async () => {
			const id = insertRecording();
			const file = insertFile(id);
			const { token } = createApiToken(t.db, {
				name: 'test',
				scopes: ['recordings:read'],
				expiresInDays: 30,
			});
			const withToken = await setup().request(downloadUrl(id, file.id), {
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(withToken.status).toBe(403);
			expect((await setup().request(downloadUrl(id, file.id))).status).toBe(401);
		});

		it('If-Range が今のファイルと違えば、範囲を無視して全体を返す', async () => {
			const id = insertRecording();
			const file = insertFile(id);
			const stale = await setup().request(downloadUrl(id, file.id), {
				headers: {
					...authenticatedHeaders(t.db),
					Range: 'bytes=50-',
					'If-Range': 'Thu, 01 Jan 1970 00:00:00 GMT',
				},
			});
			expect(stale.status).toBe(200);
			expect(Buffer.from(await stale.arrayBuffer())).toEqual(CONTENT);
			const head = await request(downloadUrl(id, file.id), { method: 'HEAD' });
			const fresh = await setup().request(downloadUrl(id, file.id), {
				headers: {
					...authenticatedHeaders(t.db),
					Range: 'bytes=50-',
					'If-Range': head.headers.get('Last-Modified') ?? '',
				},
			});
			expect(fresh.status).toBe(206);
		});

		it('部分ファイル・一時ディレクトリ・保存先の外のファイルは返さない', async () => {
			const id = insertRecording('failed');
			const part = insertFile(id, {
				directory: 'partial',
				name: 'a.mp4.part',
				fileType: 'partial',
			});
			const temporary = insertFile(id, { directory: path.join('temporary', id, 'attempt-1') });
			const outside = path.join(t.dir, 'outside.mp4');
			writeFileSync(outside, CONTENT);
			const outsideFile = insertFile(id, { filePath: outside });
			for (const file of [part, temporary, outsideFile]) {
				expect((await request(downloadUrl(id, file.id))).status).toBe(403);
			}
		});
	});
});

import { closeSync, constants, fstatSync, openSync, statSync } from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { recordingFiles, recordings } from '../database/schema';
import { isTerminalStatus } from '../recording/status-transition';
import { assertWithinRoot, PathOutsideRootError } from '../storage/safe-path';

/**
 * 録画済みの動画ファイルを読み出す（要件定義 FR-012、FR-013、§15.7）。
 * ファイル ID を経由してだけ開き、パスは受け取らない。開けるのは終了した録画の、
 * 保存先の recordings/・partial/ にある通常のファイルだけ（録画中の一時ファイルは対象外）。
 */

/** 読み出せるファイルの置き場所。録画中の一時ファイル（temporary/）は対象外 */
const SERVABLE_DIRECTORIES = ['recordings', 'partial'] as const;

/** 直接配信する（ブラウザで再生できる）コンテナ。リアルタイムのトランスコードはしない */
const PLAYABLE_CONTAINERS = new Map([
	['mp4', 'video/mp4'],
	['m4v', 'video/mp4'],
	['mov', 'video/quicktime'],
	['webm', 'video/webm'],
]);

/** 映像のコーデックが分かっているときに、直接配信してよいもの */
const PLAYABLE_VIDEO_CODECS = new Set([
	'h264',
	'avc1',
	'hevc',
	'h265',
	'hvc1',
	'hev1',
	'vp8',
	'vp9',
	'vp09',
	'av1',
	'av01',
]);

/** ダウンロードのときの種類。分からなければ汎用のものにする */
const DOWNLOAD_CONTENT_TYPES = new Map([
	...PLAYABLE_CONTAINERS,
	['mkv', 'video/x-matroska'],
	['ts', 'video/mp2t'],
	['flv', 'video/x-flv'],
]);

/** ブラウザでそのまま再生できる形式か。コーデックが分からなければコンテナで判断する */
export function isBrowserPlayable(file: {
	fileType: string;
	containerFormat: string | null;
	videoCodec: string | null;
}): boolean {
	if (file.fileType !== 'video') return false;
	const container = file.containerFormat?.toLowerCase();
	if (!container || !PLAYABLE_CONTAINERS.has(container)) return false;
	if (file.videoCodec === null) return true;
	return PLAYABLE_VIDEO_CODECS.has(file.videoCodec.toLowerCase());
}

type ByteRange = { start: number; end: number };

/**
 * Range ヘッダー（RFC 9110 §14）を解釈する。対応するのは bytes の単一の範囲だけ。
 * 複数の範囲や解釈できない値は、ヘッダーが無いものとして全体を返す（RFC で認められている）
 */
export function parseRangeHeader(
	header: string | undefined,
	size: number,
): { kind: 'full' } | { kind: 'partial'; range: ByteRange } | { kind: 'unsatisfiable' } {
	if (header === undefined) return { kind: 'full' };
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return { kind: 'full' };
	const [, first = '', last = ''] = match;
	if (first === '' && last === '') return { kind: 'full' };
	if (first === '') {
		// 末尾から last バイト
		const suffix = Number(last);
		if (suffix === 0 || size === 0) return { kind: 'unsatisfiable' };
		return { kind: 'partial', range: { start: Math.max(0, size - suffix), end: size - 1 } };
	}
	const start = Number(first);
	const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
	if (!Number.isSafeInteger(start) || start >= size) return { kind: 'unsatisfiable' };
	if (end < start) return { kind: 'full' };
	return { kind: 'partial', range: { start, end } };
}

type OpenedFile = {
	/** 開いたファイル。呼び出し側で閉じる（読み出しのストリームに渡せば、読み終えたときに閉じる） */
	fd: number;
	size: number;
	modifiedAt: Date;
	fileName: string;
	contentType: string;
};

type OpenResult =
	| { ok: true; file: OpenedFile }
	| { ok: false; error: 'not_found' | 'missing' | 'not_accessible' | 'unsupported' }
	| { ok: false; error: 'active'; status: string };

/**
 * 録画のファイルを読み出し用に開く。purpose が play なら、ブラウザで再生できる形式に限る。
 * 中断した録画の部分ファイル（.part）は、再生にもダウンロードにも使わない
 */
export function openRecordingFile(
	deps: { db: AppDatabase; storageRoot: string },
	recordingId: string,
	fileId: string,
	purpose: 'play' | 'download',
): OpenResult {
	const recording = deps.db.select().from(recordings).where(eq(recordings.id, recordingId)).get();
	const file = deps.db
		.select()
		.from(recordingFiles)
		.where(and(eq(recordingFiles.id, fileId), eq(recordingFiles.recordingId, recordingId)))
		.get();
	if (!recording || !file || file.availabilityStatus === 'deleted') {
		return { ok: false, error: 'not_found' };
	}
	// 録画中・後処理中のファイルは、書き込みや移動の途中かもしれない
	if (!isTerminalStatus(recording.status)) {
		return { ok: false, error: 'active', status: recording.status };
	}
	if (file.fileType !== 'video') return { ok: false, error: 'not_accessible' };
	if (purpose === 'play' && !isBrowserPlayable(file)) return { ok: false, error: 'unsupported' };

	// 許可ディレクトリの中にあるか（シンボリックリンクによる逸脱も含めて）確かめる（§15.7）
	const placement = servablePlacement(deps.storageRoot, file.filePath);
	if (placement !== 'inside') {
		return { ok: false, error: placement === 'missing' ? 'missing' : 'not_accessible' };
	}

	// 確かめた後にシンボリックリンクへ差し替えられても辿らないよう、O_NOFOLLOW で開く
	let fd: number;
	try {
		fd = openSync(file.filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') return { ok: false, error: 'missing' };
		if (code === 'ELOOP' || code === 'EISDIR' || code === 'EACCES' || code === 'EPERM') {
			return { ok: false, error: 'not_accessible' };
		}
		throw error;
	}
	let stat: ReturnType<typeof fstatSync>;
	try {
		stat = fstatSync(fd);
		// 確かめてから開くまでの間に途中のディレクトリを差し替えられていないか、開いたものと照合し直す。
		// 保存先の外のファイルへのハードリンク（リンクの数が 2 以上）も開かない
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			!isSameServableFile(deps.storageRoot, file.filePath, stat)
		) {
			closeSync(fd);
			return { ok: false, error: 'not_accessible' };
		}
	} catch (error) {
		closeSync(fd);
		throw error;
	}
	const container = file.containerFormat?.toLowerCase() ?? '';
	return {
		ok: true,
		file: {
			fd,
			size: stat.size,
			modifiedAt: stat.mtime,
			fileName: path.basename(file.filePath),
			contentType: DOWNLOAD_CONTENT_TYPES.get(container) ?? 'application/octet-stream',
		},
	};
}

/** 許可ディレクトリの中にあるか。保存先のディレクトリやファイルが無ければ missing */
function servablePlacement(
	storageRoot: string,
	filePath: string,
): 'inside' | 'outside' | 'missing' {
	let missing = false;
	for (const directory of SERVABLE_DIRECTORIES) {
		try {
			assertWithinRoot(path.join(storageRoot, directory), filePath);
			return 'inside';
		} catch (error) {
			if (error instanceof PathOutsideRootError) continue;
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				missing = true;
				continue;
			}
			throw error;
		}
	}
	return missing ? 'missing' : 'outside';
}

/** 開いたファイルが、今のパスの実体と同じで、許可ディレクトリの中にあるか */
function isSameServableFile(
	storageRoot: string,
	filePath: string,
	opened: { dev: number; ino: number },
): boolean {
	try {
		// assertWithinRoot がシンボリックリンクを解決して確かめる。その後で、パスの実体と開いたものを比べる
		if (servablePlacement(storageRoot, filePath) !== 'inside') return false;
		const current = statSync(filePath);
		return current.dev === opened.dev && current.ino === opened.ino;
	} catch {
		return false;
	}
}

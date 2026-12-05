import {
	constants,
	copyFileSync,
	linkSync,
	lstatSync,
	mkdirSync,
	statSync,
	unlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withSequenceNumber } from './file-name';
import { assertWithinRoot, resolveWithinRoot } from './safe-path';

/**
 * 録画データの保存先とディレクトリ構成（要件定義 §8.1、§8.2）。
 *   recordings/  完成ファイル
 *   temporary/   録画中の一時ファイル（録画ジョブ ID ごとのサブディレクトリ）
 *   partial/     異常終了などで残った部分ファイル
 */

export const STORAGE_DIRECTORIES = ['recordings', 'temporary', 'partial'] as const;
type StorageDirectory = (typeof STORAGE_DIRECTORIES)[number];

/** 同名ファイルがある場合に試す連番の上限 */
const MAX_SEQUENCE = 1_000;

const RECORDING_ID = /^[A-Za-z0-9-]{1,64}$/;

/** 録画データの保存先ルート。既定は ~/Movies/YouTubeLiveRecorder。YTLR_RECORDINGS_DIR で変更できる */
export function resolveStorageRoot(
	env: NodeJS.ProcessEnv = process.env,
	home: string = os.homedir(),
): string {
	const configured = env.YTLR_RECORDINGS_DIR;
	if (configured) {
		if (!path.isAbsolute(configured)) {
			throw new Error('YTLR_RECORDINGS_DIR は絶対パスで指定してください');
		}
		return path.resolve(configured);
	}
	return path.join(home, 'Movies', 'YouTubeLiveRecorder');
}

/**
 * 保存先ルートと各ディレクトリを作る（所有者のみ読み書き可）。
 * 各ディレクトリがシンボリックリンクなどになっている場合は、録画を始める前にエラーにする（§15.7）。
 */
export function ensureStorageLayout(root: string): void {
	for (const directory of STORAGE_DIRECTORIES) {
		const fullPath = path.join(root, directory);
		mkdirSync(fullPath, { recursive: true, mode: 0o700 });
		const stat = lstatSync(fullPath);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`保存先の ${directory}/ がディレクトリではありません`);
		}
	}
}

/** 録画ジョブの一時ディレクトリ（temporary/<録画ジョブID>/attempt-N） */
export function temporaryAttemptDirectory(
	root: string,
	recordingId: string,
	attemptNumber: number,
): string {
	if (!RECORDING_ID.test(recordingId)) throw new Error('録画ジョブ ID の形式が正しくありません');
	if (!Number.isInteger(attemptNumber) || attemptNumber < 1) {
		throw new Error('試行回数が正しくありません');
	}
	return resolveWithinRoot(root, path.join('temporary', recordingId, `attempt-${attemptNumber}`));
}

/** ハードリンクを作れないファイルシステム（exFAT、SMB など）で返るエラー */
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS', 'EMLINK']);

type LinkFunction = (source: string, target: string) => void;

type PlacedFile = {
	/** 配置先の絶対パス */
	target: string;
	/**
	 * 一時ファイル側を外す。DB に配置先を記録してから呼ぶ。
	 * 失敗しても配置先のファイルは残るので、呼び出し側は警告を残すだけでよい
	 */
	releaseSource(): void;
};

/**
 * 終了した録画の一時ファイルを recordings/ または partial/ に置く。
 * 同名のファイルがあれば連番を付け、既存のファイルを上書きしない。
 * 元のファイルはこの時点では消さない（DB の更新前に落ちてもファイルを見失わないため）。
 * 録画中のファイルには使わないこと（CLAUDE.md）。
 */
export function placeIntoStorage(input: {
	root: string;
	sourcePath: string;
	destination: Exclude<StorageDirectory, 'temporary'>;
	fileName: string;
	/** destination の下のサブディレクトリ（例: 録画ジョブ ID/attempt-1） */
	subdirectory?: string;
	/** テスト用の差し替え */
	link?: LinkFunction;
}): PlacedFile {
	const link = input.link ?? linkSync;
	const source = assertWithinRoot(input.root, input.sourcePath);
	assertWithinRoot(path.join(input.root, 'temporary'), source);
	const directory = resolveWithinRoot(
		input.root,
		path.join(input.destination, input.subdirectory ?? ''),
	);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const sourceSize = statSync(source).size;
	for (let n = 1; n <= MAX_SEQUENCE; n++) {
		const target = resolveWithinRoot(
			input.root,
			path.join(input.destination, input.subdirectory ?? '', withSequenceNumber(input.fileName, n)),
		);
		try {
			// rename は既存ファイルを上書きするため、ハードリンク（既存なら EEXIST）で作る
			link(source, target);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? '';
			if (code === 'EEXIST') continue;
			if (!LINK_UNSUPPORTED.has(code)) throw error;
			// ハードリンクを作れない場合は、既存ファイルを上書きしないコピーに切り替える
			try {
				copyFileSync(source, target, constants.COPYFILE_EXCL);
			} catch (copyError) {
				if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') continue;
				throw copyError;
			}
			if (statSync(target).size !== sourceSize) {
				throw new Error('コピーしたファイルの大きさが元と一致しません');
			}
		}
		return { target, releaseSource: () => unlinkSync(source) };
	}
	throw new Error('同名のファイルが多すぎるため、保存先を決められません');
}

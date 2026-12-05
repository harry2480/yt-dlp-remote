import { linkSync, mkdirSync, unlinkSync } from 'node:fs';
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

const STORAGE_DIRECTORIES = ['recordings', 'temporary', 'partial'] as const;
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

/** 保存先ルートと各ディレクトリを作る（所有者のみ読み書き可） */
export function ensureStorageLayout(root: string): void {
	for (const directory of STORAGE_DIRECTORIES) {
		mkdirSync(path.join(root, directory), { recursive: true, mode: 0o700 });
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

/**
 * 終了した録画の一時ファイルを recordings/ または partial/ へ移す。
 * 同名のファイルがあれば連番を付け、既存のファイルを上書きしない。移した先の絶対パスを返す。
 * 録画中のファイルには使わないこと（CLAUDE.md）。
 */
export function moveIntoStorage(input: {
	root: string;
	sourcePath: string;
	destination: Exclude<StorageDirectory, 'temporary'>;
	fileName: string;
}): string {
	const source = assertWithinRoot(input.root, input.sourcePath);
	assertWithinRoot(path.join(input.root, 'temporary'), source);
	for (let n = 1; n <= MAX_SEQUENCE; n++) {
		const target = resolveWithinRoot(
			input.root,
			path.join(input.destination, withSequenceNumber(input.fileName, n)),
		);
		try {
			// rename は既存ファイルを上書きするため、ハードリンク（既存なら EEXIST）で作ってから元を外す
			linkSync(source, target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
			throw error;
		}
		unlinkSync(source);
		return target;
	}
	throw new Error('同名のファイルが多すぎるため、保存先を決められません');
}

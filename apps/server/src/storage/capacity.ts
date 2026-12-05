import { lstatSync, readdirSync, statfsSync } from 'node:fs';
import path from 'node:path';

/**
 * 保存先の容量の取得と、容量が足りるかどうかの判定（要件定義 §8.4、§8.5、§19）。
 * 判定は純粋な関数にし、ファイルシステムの値は注入してテストする。
 */

export const DEFAULT_MINIMUM_FREE_BYTES = 10 * 1024 ** 3;

export type VolumeStats = { totalBytes: number; freeBytes: number };

type StorageUsage = VolumeStats & {
	/** 完成した録画（recordings/）の合計 */
	recordingsBytes: number;
	/** 録画中・結合前の一時ファイル（temporary/）の合計 */
	temporaryBytes: number;
	/** 部分ファイル（partial/）の合計 */
	partialBytes: number;
};

export type CapacityStatus = {
	ok: boolean;
	freeBytes: number;
	/** 必要な空き容量（最低空き容量＋結合の作業領域） */
	requiredBytes: number;
	minimumFreeBytes: number;
	/** 結合の作業領域の見積もり */
	workingBytes: number;
};

/** 保存先ボリュームの総容量と空き容量（一般ユーザーが使える容量） */
export function readVolumeStats(root: string): VolumeStats {
	const stats = statfsSync(root);
	return {
		totalBytes: stats.blocks * stats.bsize,
		freeBytes: stats.bavail * stats.bsize,
	};
}

/** ディレクトリ配下の通常ファイルの合計サイズ。シンボリックリンクはたどらない */
export function measureDirectoryBytes(dir: string): number {
	let total = 0;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return 0;
	}
	for (const name of entries) {
		const target = path.join(dir, name);
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(target);
		} catch {
			// 録画中に消えた一時ファイルなど
			continue;
		}
		if (stats.isDirectory()) total += measureDirectoryBytes(target);
		else if (stats.isFile()) total += stats.size;
	}
	return total;
}

export function readStorageUsage(
	root: string,
	readVolume: (root: string) => VolumeStats = readVolumeStats,
): StorageUsage {
	return {
		...readVolume(root),
		recordingsBytes: measureDirectoryBytes(path.join(root, 'recordings')),
		temporaryBytes: measureDirectoryBytes(path.join(root, 'temporary')),
		partialBytes: measureDirectoryBytes(path.join(root, 'partial')),
	};
}

/**
 * 空き容量が足りるか。FFmpeg の結合では元の断片と結合後のファイルが一時的に並ぶため、
 * 録画中のファイル（一時ファイル）と同じ大きさを作業領域として最低空き容量に上乗せする（§8.4）。
 */
export function evaluateCapacity(input: {
	freeBytes: number;
	minimumFreeBytes: number;
	temporaryBytes: number;
}): CapacityStatus {
	const workingBytes = Math.max(0, input.temporaryBytes);
	const requiredBytes = input.minimumFreeBytes + workingBytes;
	return {
		ok: input.freeBytes >= requiredBytes,
		freeBytes: input.freeBytes,
		requiredBytes,
		minimumFreeBytes: input.minimumFreeBytes,
		workingBytes,
	};
}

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
	/** 新しい録画を始めてよいか（最低空き容量＋結合の作業領域があるか） */
	ok: boolean;
	/** 最低空き容量を下回っているか。下回ったら実行中の録画も止める */
	belowMinimum: boolean;
	freeBytes: number;
	/** 新しい録画を始めるのに必要な空き容量（最低空き容量＋結合の作業領域） */
	requiredBytes: number;
	minimumFreeBytes: number;
	/** 結合の作業領域の見積もり（実行中の録画の一時ファイルの合計） */
	workingBytes: number;
	/** 確かめた時刻（単調増加時計、ミリ秒） */
	checkedAt: number;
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
 * 新しい録画を始める前は、実行中の録画の一時ファイルと同じ大きさを作業領域として最低空き容量に上乗せする（§8.4）。
 * 録画中は最低空き容量だけを見る（作業領域まで見ると、録画が進むほど使える容量が半分に近づくため）。
 */
export function evaluateCapacity(input: {
	freeBytes: number;
	minimumFreeBytes: number;
	/** 実行中の録画の一時ファイルの合計 */
	workingBytes: number;
	checkedAt?: number;
}): CapacityStatus {
	const workingBytes = Math.max(0, input.workingBytes);
	const requiredBytes = input.minimumFreeBytes + workingBytes;
	return {
		ok: input.freeBytes >= requiredBytes,
		belowMinimum: input.freeBytes < input.minimumFreeBytes,
		freeBytes: input.freeBytes,
		requiredBytes,
		minimumFreeBytes: input.minimumFreeBytes,
		workingBytes,
		checkedAt: input.checkedAt ?? performance.now(),
	};
}

import path from 'node:path';
import {
	type CapacityStatus,
	DEFAULT_MINIMUM_FREE_BYTES,
	evaluateCapacity,
	measureDirectoryBytes,
	readVolumeStats,
	type VolumeStats,
} from './capacity';

/**
 * 保存先の空き容量の監視（要件定義 §8.4、§8.5、storage_check_interval 既定 10 秒）。
 * 録画中は周期的に確かめ、録画開始前は check() でその時点の値を確かめる。
 */
export type StorageMonitor = {
	/** その時点の空き容量を確かめる（録画開始前） */
	check(): CapacityStatus;
	/** 直近に確かめた結果。まだ確かめていなければ null */
	latest(): CapacityStatus | null;
	/** 直近の結果が監視の間隔より新しければそれを、古ければ確かめ直した結果を返す */
	current(): CapacityStatus;
	start(): void;
	stop(): void;
};

export function createStorageMonitor(options: {
	root: string;
	minimumFreeBytes?: number;
	intervalMs?: number;
	readVolume?: (root: string) => VolumeStats;
	/**
	 * 実行中（再試行待ちを含む）の録画ジョブの ID。結合の作業領域は、これらの一時ファイル
	 * （temporary/<id>/）だけで見積もる。移せずに残ったファイルや前回の異常終了の残りは数えない
	 */
	activeRecordingIds?: () => Iterable<string>;
	/** 容量が足りる・足りないが切り替わったとき（初回を含む）に呼ぶ */
	onChange?: (status: CapacityStatus) => void;
	/** 容量の取得に失敗したとき */
	onError?: (error: unknown) => void;
}): StorageMonitor {
	const minimumFreeBytes = options.minimumFreeBytes ?? DEFAULT_MINIMUM_FREE_BYTES;
	const intervalMs = options.intervalMs ?? 10_000;
	const readVolume = options.readVolume ?? readVolumeStats;
	let last: CapacityStatus | null = null;
	let timer: NodeJS.Timeout | undefined;

	function measureWorkingBytes(): number {
		let total = 0;
		for (const id of options.activeRecordingIds?.() ?? []) {
			// ID は DB の UUID。パスの区切りなどを含む値は数えない
			if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
			total += measureDirectoryBytes(path.join(options.root, 'temporary', id));
		}
		return total;
	}

	function check(): CapacityStatus {
		const status = evaluateCapacity({
			freeBytes: readVolume(options.root).freeBytes,
			minimumFreeBytes,
			workingBytes: measureWorkingBytes(),
		});
		const changed = last === null || last.ok !== status.ok;
		last = status;
		if (changed) {
			try {
				options.onChange?.(status);
			} catch (error) {
				options.onError?.(error);
			}
		}
		return status;
	}

	function poll() {
		try {
			check();
		} catch (error) {
			options.onError?.(error);
		}
	}

	return {
		check,
		latest: () => last,
		current() {
			if (last && performance.now() - last.checkedAt < intervalMs) return last;
			return check();
		},
		start() {
			if (timer) return;
			timer = setInterval(poll, intervalMs);
			poll();
		},
		stop() {
			if (timer) clearInterval(timer);
			timer = undefined;
		},
	};
}

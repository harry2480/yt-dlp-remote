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
	start(): void;
	stop(): void;
};

export function createStorageMonitor(options: {
	root: string;
	minimumFreeBytes?: number;
	intervalMs?: number;
	readVolume?: (root: string) => VolumeStats;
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

	function check(): CapacityStatus {
		const status = evaluateCapacity({
			freeBytes: readVolume(options.root).freeBytes,
			minimumFreeBytes,
			temporaryBytes: measureDirectoryBytes(path.join(options.root, 'temporary')),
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

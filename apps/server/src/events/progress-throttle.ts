/**
 * 録画の進捗通知の間引き（要件定義 §14.2、progress_update_interval 既定 1 秒）。
 * 録画ごとに、前回の通知から間隔が空いていればすぐに通知し、空いていなければ最新の 1 件だけを保持して
 * 間隔が空いた時点で通知する。保持するのは録画ごとに 1 件だけなので、メモリは録画数に比例する。
 */
type ProgressThrottle = {
	push(recordingId: string, message: string): void;
	/** 録画の終了時に呼ぶ。保持している通知を捨て、状態を消す */
	clear(recordingId: string): void;
	dispose(): void;
};

type Entry = { lastEmittedAt: number; pending: string | null; timer: NodeJS.Timeout | null };

export function createProgressThrottle(options: {
	intervalMs?: number;
	emit: (recordingId: string, message: string) => void;
	now?: () => number;
}): ProgressThrottle {
	const intervalMs = options.intervalMs ?? 1_000;
	// 時刻の変更の影響を受けないよう、単調増加時計で間隔を測る
	const now = options.now ?? (() => performance.now());
	const entries = new Map<string, Entry>();

	function emit(recordingId: string, entry: Entry, message: string) {
		entry.lastEmittedAt = now();
		entry.pending = null;
		try {
			options.emit(recordingId, message);
		} catch {
			// 通知の失敗で録画処理を止めない（タイマーから呼ばれる場合も例外を外へ出さない）
		}
	}

	return {
		push(recordingId, message) {
			let entry = entries.get(recordingId);
			if (!entry) {
				entry = { lastEmittedAt: Number.NEGATIVE_INFINITY, pending: null, timer: null };
				entries.set(recordingId, entry);
			}
			const elapsed = now() - entry.lastEmittedAt;
			if (elapsed >= intervalMs && entry.timer === null) {
				emit(recordingId, entry, message);
				return;
			}
			entry.pending = message;
			if (entry.timer !== null) return;
			const target = entry;
			target.timer = setTimeout(() => {
				target.timer = null;
				if (target.pending !== null) emit(recordingId, target, target.pending);
			}, intervalMs - elapsed);
		},
		clear(recordingId) {
			const entry = entries.get(recordingId);
			if (entry?.timer) clearTimeout(entry.timer);
			entries.delete(recordingId);
		},
		dispose() {
			for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
			entries.clear();
		},
	};
}

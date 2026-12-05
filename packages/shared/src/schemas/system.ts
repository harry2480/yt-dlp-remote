/** GET /api/v1/system の応答（api.md §5.1） */
export type SystemInfoResponse = {
	version: string | null;
	/** UTC の ISO 8601 */
	serverTime: string;
	timezone: string;
	startedAt: string;
	uptimeSeconds: number;
	nodeVersion: string;
	platform: string;
	/** 未終了の録画数 */
	activeRecordings: number;
	/** 電源とスリープ防止の状態（§16.3）。スリープ防止を動かしていなければ null */
	power: PowerStatusResponse | null;
};

/** 電源とスリープ防止の状態 */
export type PowerStatusResponse = {
	/** バッテリーで動いているか。調べられなければ null */
	onBattery: boolean | null;
	/** バッテリー残量（%）。バッテリーが無い・調べられなければ null */
	batteryPercent: number | null;
	/** AC 電源時のスリープ防止モード */
	mode: 'recording_only' | 'scheduled_or_recording' | 'always' | 'never';
	/** バッテリー駆動中もスリープを防ぐか */
	preventOnBattery: boolean;
	/** いまスリープを防いでいるか（caffeinate が動いているか） */
	active: boolean;
};

/** GET /api/v1/system/storage の応答 */
export type StorageStatusResponse = {
	root: string | null;
	freeBytes: number;
	minimumFreeBytes: number;
	/** 新しい録画を始めるのに必要な空き容量 */
	requiredBytes: number;
	workingBytes: number;
	canStartRecording: boolean;
	belowMinimum: boolean;
};

/** 依存ツールの情報 */
export type DependencyStatusResponse = {
	name: 'yt-dlp' | 'ffmpeg' | 'ffprobe';
	path: string | null;
	version: string | null;
	status: 'available' | 'not_configured' | 'unavailable';
	/** Homebrew で入れたものは Homebrew で更新する。パスが無ければ null */
	managedBy: 'homebrew' | 'other' | null;
	/** 更新のコマンド（Homebrew 管理のときだけ）。案内として表示し、サーバーからは実行しない */
	updateCommand: string | null;
};

/** GET /api/v1/system/dependencies の応答 */
export type DependenciesResponse = {
	items: DependencyStatusResponse[];
	/** 確かめた時刻（ISO 8601） */
	checkedAt: string | null;
	/** 更新してよいか。録画中（待機・起動中を含む）は更新しない（§22.5） */
	updateAllowed: boolean;
};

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
};

/** GET /api/v1/system/dependencies の応答 */
export type DependenciesResponse = { items: DependencyStatusResponse[] };

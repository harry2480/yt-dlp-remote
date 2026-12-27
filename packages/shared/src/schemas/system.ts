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
	/** Tailscale の状態（§11.5・§22.3）。調べない構成では null */
	tailscale: TailscaleStatusResponse | null;
	/**
	 * 公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）を設定しているか（§15.4）。
	 * 未設定だと変更系の要求の Origin を Host ヘッダーと比べるため、DNS リバインディングに弱い
	 */
	publicOriginConfigured: boolean;
};

/**
 * Tailscale の状態。CLI の出力はそのまま返さず、必要な項目だけを取り出す。
 * 認証の無い /health には出さない（Tailnet 名を含むため）
 */
export type TailscaleStatusResponse = {
	/** 接続中・未接続（ログイン前・停止中など）・不明（CLI が無い・失敗した・出力を読めない） */
	state: 'connected' | 'disconnected' | 'unknown';
	/** CLI が返した状態名（例: Running、NeedsLogin）。読めなければ null */
	backendState: string | null;
	/** tailscale の CLI が決まった場所に見つかったか */
	cliFound: boolean;
	/** Tailscale Serve がこのサーバーのポートへ転送しているか */
	serve: 'configured' | 'not_configured' | 'unknown';
	/** Tailscale Funnel（インターネットへの公開）が有効か。使わない（§15.1） */
	funnel: 'off' | 'on' | 'unknown';
	/** この Mac の Tailnet 上の名前（例: mac.example.ts.net）。読めなければ null */
	dnsName: string | null;
	/** Serve を設定するコマンド。案内として表示し、サーバーからは実行しない */
	serveCommand: string;
	/** 確かめた時刻（ISO 8601） */
	checkedAt: string;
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

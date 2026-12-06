import type { RecordingStatus, StopReason } from '@app/shared';

/**
 * 停止理由と最終ステータスの判定（要件定義 §10.3、§10.4、FR-004、FR-007）。
 */

/** 録画の終了時に観測した事実。複数が同時に成り立つ場合がある。 */
type StopSignals = {
	/** 利用者の停止要求が DB に記録されている */
	userRequested?: boolean;
	/** 終了時刻指定の時刻に到達した */
	scheduledEndReached?: boolean;
	/** 終了条件「録画時間指定」に到達した */
	durationLimitReached?: boolean;
	/** システム全体の最大録画時間（max_recording_duration）に到達した */
	maximumDurationReached?: boolean;
	/** 空き容量不足で安全停止した */
	diskFull?: boolean;
	/** ホスト（バックエンド・Mac）の終了による停止 */
	hostShutdown?: boolean;
	/** 録画プロセスが配信終了を検出して正常終了した */
	streamEnded?: boolean;
	/** ネットワーク障害を検出した */
	networkError?: boolean;
	/** 録画プロセスが異常終了した */
	processError?: boolean;
};

/**
 * 停止理由は、停止処理を始めた時点（停止要求の記録、容量不足の検出など）で確定して DB に保存し、
 * 後から観測した事実で上書きしない。この関数は、理由が未確定のままプロセスが終了した場合に
 * 観測した事実から理由を決めるために使う。
 *
 * 停止理由の優先順位。上にあるほど「停止を引き起こした原因」として優先する。
 * 利用者やシステムが意図して止めた理由を、その結果として起きた現象（プロセス終了など）より優先する。
 */
const PRIORITY: readonly [keyof StopSignals, StopReason][] = [
	['userRequested', 'user_requested'],
	['diskFull', 'disk_full'],
	['hostShutdown', 'host_shutdown'],
	['maximumDurationReached', 'maximum_duration'],
	['durationLimitReached', 'duration_limit'],
	['scheduledEndReached', 'scheduled_end'],
	// 回線断を yt-dlp が配信終了と区別できない場合の扱いは Phase 0（#17）の実機検証で確定する（暫定）
	['streamEnded', 'stream_ended'],
	['networkError', 'network_error'],
	['processError', 'process_error'],
];

export function determineStopReason(signals: StopSignals): StopReason {
	for (const [key, reason] of PRIORITY) {
		if (signals[key]) {
			return reason;
		}
	}
	return 'unknown';
}

/**
 * 意図した終了（正常に録画を終えたとみなせる理由）。
 * maximum_duration はシステムの安全上限による打ち切りだが、利用者が設定した上限どおりの終了として
 * 障害（partial）とは区別する。
 */
const INTENDED_STOP_REASONS: readonly StopReason[] = [
	'stream_ended',
	'user_requested',
	'scheduled_end',
	'duration_limit',
	'maximum_duration',
];

export function isIntendedStop(reason: StopReason): boolean {
	return INTENDED_STOP_REASONS.includes(reason);
}

type FinalStatusInput = {
	reason: StopReason;
	/**
	 * 録画の動画ファイルがある（yt-dlp が完成させたもの、または録画後に結合したもの）。
	 * FFprobe の検証の成否は問わない。検証に失敗しても録画の状態は変えない（§7.7）
	 */
	hasValidFile: boolean;
	/** 録画（recording）まで進んだことがある */
	recordingStarted: boolean;
};

/**
 * 停止処理・ファイル処理後の最終ステータスを決める。
 * - 意図した終了で有効なファイルがある → completed（手動停止も含む）
 * - 障害で終わったが有効なファイルがある → partial
 * - 録画開始前に利用者が止めた → cancelled（録画失敗として扱わない）
 * - 有効なファイルが無い → ホスト終了なら interrupted、それ以外は failed
 */
export function resolveFinalStatus(
	input: FinalStatusInput,
): Extract<RecordingStatus, 'completed' | 'partial' | 'cancelled' | 'failed' | 'interrupted'> {
	const { reason, hasValidFile, recordingStarted } = input;
	if (hasValidFile) {
		return isIntendedStop(reason) ? 'completed' : 'partial';
	}
	if (reason === 'user_requested' && !recordingStarted) {
		return 'cancelled';
	}
	return reason === 'host_shutdown' ? 'interrupted' : 'failed';
}

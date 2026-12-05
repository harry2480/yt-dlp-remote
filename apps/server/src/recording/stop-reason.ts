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

/** 意図した終了（正常に録画を終えたとみなせる理由） */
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

/**
 * ファイル処理後の最終ステータスを決める。
 * - 意図した終了で有効なファイルがある → completed（手動停止も含む）
 * - 障害で終わったが有効なファイルがある → partial
 * - 有効なファイルが無い → ホスト終了なら interrupted、それ以外は failed
 */
export function resolveFinalStatus(
	reason: StopReason,
	hasValidFile: boolean,
): Extract<RecordingStatus, 'completed' | 'partial' | 'failed' | 'interrupted'> {
	if (hasValidFile) {
		return isIntendedStop(reason) ? 'completed' : 'partial';
	}
	return reason === 'host_shutdown' ? 'interrupted' : 'failed';
}

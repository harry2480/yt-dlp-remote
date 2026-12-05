import type { StopReason } from '@app/shared';
import type { RecordingExit } from './engine';

/**
 * 録画プロセスの終了結果から停止理由を判定する（要件定義 §10.4、§7.5）。
 * 利用者の停止要求など、停止処理の開始時に確定した理由がある場合はそちらを優先する（呼び出し側の責務）。
 */

/** 一時的なネットワーク障害とみなす出力 */
const NETWORK_ERROR_PATTERNS = [
	/HTTP Error 5\d\d/i,
	/HTTP Error 429/i,
	/Connection (?:reset|refused|aborted)/i,
	/timed out/i,
	/Temporary failure in name resolution/i,
	/Network is unreachable/i,
	/\(network\)/i,
];

type ClassifyOptions = {
	/** バックエンドの終了処理で止めた */
	hostShutdown?: boolean;
};

export function classifyExit(exit: RecordingExit, options: ClassifyOptions = {}): StopReason {
	if (options.hostShutdown) {
		return 'host_shutdown';
	}
	if (exit.exitCode === 0) {
		return 'stream_ended';
	}
	if (NETWORK_ERROR_PATTERNS.some((pattern) => pattern.test(exit.stderrTail))) {
		return 'network_error';
	}
	return 'process_error';
}

/** 標準エラー出力から、記録用の短いエラーメッセージを取り出す */
export function summarizeStderr(stderrTail: string): string | null {
	const lines = stderrTail
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '');
	const last = lines.findLast((line) => line.startsWith('ERROR')) ?? lines.at(-1);
	return last ? last.slice(0, 500) : null;
}

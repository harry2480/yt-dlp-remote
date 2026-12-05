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

/**
 * 認証やアクセス制限で録画できないことを示す出力（§7.5、FR-003）。
 * これらは回避せず、再試行もしない。配信の削除・非公開化も同じく再試行しない。
 * 【未検証】実際の yt-dlp のメッセージは実機で確かめていない（#58）
 */
const ACCESS_RESTRICTED_PATTERNS = [
	/Sign in to confirm/i,
	/members[- ]only/i,
	/Join this channel/i,
	/requires? (?:payment|purchase|authentication|login)/i,
	/login required/i,
	/Private video/i,
	/This live (?:stream|event) (?:recording )?is not available/i,
	/video (?:has been|was) removed/i,
	/Video unavailable/i,
];
// HTTP Error 403 は含めない。署名付き URL の期限切れなど、再試行（URL の取り直し）で回復する場合がある

/** 認証要求・アクセス制限・削除・非公開で、再試行しても録画できない終了か */
export function isAccessRestricted(stderrTail: string): boolean {
	return ACCESS_RESTRICTED_PATTERNS.some((pattern) => pattern.test(stderrTail));
}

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

import { ACTIVE_RECORDING_STATUSES, type RecordingStatus } from '@app/shared';

/**
 * 録画ステータスの許可遷移表（要件定義 §10.2、§10.3）。
 * 表にない遷移はすべて拒否する。
 *
 * - 基本経路: queued → (waiting →) starting → recording → stopping → processing → completed
 * - 配信開始待ちは yt-dlp の待機機能を使うため（§29.4）、待機中のプロセスがそのまま録画を始める
 *   waiting → recording と、待機中の停止 waiting → stopping を許可する
 * - 配信が自然に終わった場合は recording から直接 processing へ進む
 * - 一時的な障害は retrying を経由して starting へ戻る（配信開始待ち中の障害も含む）
 * - partial は FFprobe 検証（FR-007 手順6）を経た processing からのみ決める
 * - 録画開始前の取消は cancelled（停止処理を経る場合は stopping → cancelled）、実行期限超過は missed。
 *   配信開始待ちで最大待機時間を過ぎた場合も waiting → missed。配信開始前の再試行で
 *   起動し直した（starting のまま待っている）場合は starting → missed（FR-003、§10.3）
 * - failed / interrupted は利用者の再実行（§11.3 retry）で queued に戻せる。
 *   再実行の対象範囲は docs/api.md §3.2 で未決のため、暫定でこの 2 つに限る
 */
const ALLOWED_TRANSITIONS: Readonly<Record<RecordingStatus, readonly RecordingStatus[]>> = {
	queued: ['waiting', 'starting', 'cancelled', 'missed', 'failed'],
	waiting: [
		'starting',
		'recording',
		'retrying',
		'stopping',
		'cancelled',
		'missed',
		'failed',
		'interrupted',
	],
	starting: ['recording', 'retrying', 'stopping', 'missed', 'failed', 'interrupted'],
	recording: ['stopping', 'processing', 'retrying', 'failed', 'interrupted'],
	retrying: ['starting', 'stopping', 'processing', 'failed', 'interrupted'],
	stopping: ['processing', 'cancelled', 'failed', 'interrupted'],
	processing: ['completed', 'partial', 'failed', 'interrupted'],
	completed: [],
	partial: [],
	failed: ['queued'],
	interrupted: ['queued'],
	cancelled: [],
	missed: [],
};

export class InvalidStatusTransitionError extends Error {
	constructor(
		readonly from: RecordingStatus,
		readonly to: RecordingStatus,
	) {
		super(`録画ステータスを ${from} から ${to} へ変更できません`);
		this.name = 'InvalidStatusTransitionError';
	}
}

export function canTransition(from: RecordingStatus, to: RecordingStatus): boolean {
	return ALLOWED_TRANSITIONS[from].includes(to);
}

/** 許可されていない遷移なら例外を投げる。 */
export function assertTransition(from: RecordingStatus, to: RecordingStatus): void {
	if (!canTransition(from, to)) {
		throw new InvalidStatusTransitionError(from, to);
	}
}

export function isTerminalStatus(status: RecordingStatus): boolean {
	return !(ACTIVE_RECORDING_STATUSES as readonly RecordingStatus[]).includes(status);
}

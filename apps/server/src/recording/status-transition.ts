import { ACTIVE_RECORDING_STATUSES, type RecordingStatus } from '@app/shared';

/**
 * 録画ステータスの許可遷移表（要件定義 §10.2、§10.3）。
 * 表にない遷移はすべて拒否する。
 *
 * - 基本経路: queued → (waiting →) starting → recording → stopping → processing → completed
 * - 配信が自然に終わった場合は recording から直接 processing へ進む
 * - 一時的な障害は retrying を経由して starting へ戻る
 * - 復旧不能な障害は partial / failed / interrupted で終わる
 * - 録画開始前の取消は cancelled、実行期限超過は missed
 * - failed / interrupted は利用者の再実行（§11.3 retry）で queued に戻せる
 */
const ALLOWED_TRANSITIONS: Readonly<Record<RecordingStatus, readonly RecordingStatus[]>> = {
	queued: ['waiting', 'starting', 'cancelled', 'missed', 'failed', 'interrupted'],
	waiting: ['starting', 'cancelled', 'failed', 'interrupted'],
	starting: ['recording', 'retrying', 'stopping', 'failed', 'interrupted'],
	recording: ['stopping', 'processing', 'retrying', 'partial', 'failed', 'interrupted'],
	retrying: ['starting', 'stopping', 'processing', 'failed', 'interrupted'],
	stopping: ['processing', 'partial', 'failed', 'interrupted'],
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

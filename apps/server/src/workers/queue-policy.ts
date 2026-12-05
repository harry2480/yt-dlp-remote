import type { EndConditionType } from '../database/schema';

/**
 * 待機キューの取得方針（要件定義 FR-008、§6.4）。
 * - 同時録画数の上限を超えて起動しない（空き枠の数だけ取り出す）
 * - 予約由来のジョブを即時録画より先に取り出す
 * - 待機期限を過ぎたジョブは起動せず missed にする
 * 実行中の録画には関与しない（自動的に中断しない）。
 */

/** 待機キューに並んでいる録画ジョブ（判定に必要な項目だけ） */
export type QueuedJob = {
	id: string;
	scheduleId: string | null;
	/** 予約の開始日時（予約由来のジョブのみ） */
	scheduledAt: Date | null;
	requestedAt: Date;
	endType: EndConditionType;
	endAt: Date | null;
};

type QueueExpiry = {
	id: string;
	/** end_passed: 終了時刻を過ぎた。wait_expired: 待機期限（missed_schedule_grace）を過ぎた */
	reason: 'end_passed' | 'wait_expired';
};

type QueuePlan = {
	/** missed にするジョブ */
	expired: QueueExpiry[];
	/** 起動するジョブ（取り出す順） */
	launch: string[];
};

/** 待機の基準時刻。予約由来なら予約の開始日時、即時録画なら登録日時 */
function baseTime(job: QueuedJob): Date {
	return job.scheduledAt ?? job.requestedAt;
}

function expiryOf(job: QueuedJob, now: Date, missedGraceMs: number): QueueExpiry | null {
	// 終了時刻を過ぎた録画は実行しない（§6.4）
	if (job.endType === 'end_at' && job.endAt && job.endAt.getTime() <= now.getTime()) {
		return { id: job.id, reason: 'end_passed' };
	}
	if (now.getTime() - baseTime(job).getTime() > missedGraceMs) {
		return { id: job.id, reason: 'wait_expired' };
	}
	return null;
}

/** 予約由来を先に、それぞれ基準時刻の古い順に並べる */
function compareJobs(a: QueuedJob, b: QueuedJob): number {
	const aScheduled = a.scheduleId !== null;
	const bScheduled = b.scheduleId !== null;
	if (aScheduled !== bScheduled) return aScheduled ? -1 : 1;
	const byBase = baseTime(a).getTime() - baseTime(b).getTime();
	if (byBase !== 0) return byBase;
	return a.requestedAt.getTime() - b.requestedAt.getTime();
}

export function planQueue(
	jobs: readonly QueuedJob[],
	options: { now: Date; availableSlots: number; missedGraceMs: number },
): QueuePlan {
	const expired: QueueExpiry[] = [];
	const candidates: QueuedJob[] = [];
	for (const job of jobs) {
		const expiry = expiryOf(job, options.now, options.missedGraceMs);
		if (expiry) expired.push(expiry);
		else candidates.push(job);
	}
	const slots = Math.max(0, Math.floor(options.availableSlots));
	const launch = candidates
		.sort(compareJobs)
		.slice(0, slots)
		.map((job) => job.id);
	return { expired, launch };
}

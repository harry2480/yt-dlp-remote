import type { EndConditionType } from '../database/schema';

/**
 * 待機キューの取得方針（要件定義 FR-008、§6.4）。
 * - 同時録画数の上限を超えて起動しない（空き枠の数だけ取り出す）
 * - 予約由来のジョブを即時録画より先に取り出す
 * - 待機期限を過ぎたジョブは起動せず missed にする。待機期限は待機キューに入った時刻（requested_at）から数える。
 *   予約由来のジョブは、スケジューラーが遅延実行の許容時間（§6.4）を判定してから登録する。
 *   失敗した録画を再実行する場合（§11.3）は、待機キューに戻す時に requested_at を更新すること
 * - 配信開始を待つジョブ（wait_for_live）は、録画の枠ではなく待機の枠（max_concurrent_waiting_jobs）で数える。
 *   待機の枠が空いていなければ queued のまま待つ（FR-003）
 * 実行中の録画には関与しない（自動的に中断しない）。
 */

/** 待機キューに並んでいる録画ジョブ（判定に必要な項目だけ） */
export type QueuedJob = {
	id: string;
	scheduleId: string | null;
	/** 予約の開始日時（予約由来のジョブのみ）。並び順にだけ使う */
	scheduledAt: Date | null;
	/** 待機キューに入った時刻。待機期限はここから数える */
	requestedAt: Date;
	endType: EndConditionType;
	endAt: Date | null;
	/** 配信開始を待つ（yt-dlp の待機機能で待つため、待機の枠で数える） */
	waitForLive: boolean;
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

/** 並び順の基準時刻。予約由来なら予約の開始日時、即時録画なら登録日時 */
function baseTime(job: QueuedJob): Date {
	return job.scheduledAt ?? job.requestedAt;
}

function expiryOf(job: QueuedJob, now: Date, missedGraceMs: number): QueueExpiry | null {
	// 終了時刻を過ぎた録画は実行しない（§6.4）
	if (job.endType === 'end_at' && job.endAt && job.endAt.getTime() <= now.getTime()) {
		return { id: job.id, reason: 'end_passed' };
	}
	// 配信開始待ちのジョブは、待機の枠が空くまで queued で待つ（FR-003）。待機キューの期限では missed にしない
	if (!job.waitForLive && now.getTime() - job.requestedAt.getTime() > missedGraceMs) {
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
	options: {
		now: Date;
		/** 録画の空き枠 */
		availableSlots: number;
		/** 配信開始待ちの空き枠。省略すると録画の空き枠を使う */
		availableWaitingSlots?: number;
		missedGraceMs: number;
	},
): QueuePlan {
	const expired: QueueExpiry[] = [];
	const candidates: QueuedJob[] = [];
	for (const job of jobs) {
		const expiry = expiryOf(job, options.now, options.missedGraceMs);
		if (expiry) expired.push(expiry);
		else candidates.push(job);
	}
	const slots = { record: Math.max(0, Math.floor(options.availableSlots)), wait: 0 };
	slots.wait =
		options.availableWaitingSlots === undefined
			? slots.record
			: Math.max(0, Math.floor(options.availableWaitingSlots));
	const separate = options.availableWaitingSlots !== undefined;
	const launch: string[] = [];
	for (const job of candidates.sort(compareJobs)) {
		const kind = separate && job.waitForLive ? 'wait' : 'record';
		if (slots[kind] <= 0) continue;
		slots[kind] -= 1;
		// 枠を分けない場合は、どちらの種類も同じ枠を使う
		if (!separate) slots.wait = slots.record;
		launch.push(job.id);
	}
	return { expired, launch };
}

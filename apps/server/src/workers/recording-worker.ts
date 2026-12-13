import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
	type RecordingStatus,
	type ServerEvent,
	STOP_REASONS,
	type StopReason,
	type VideoMetadata,
} from '@app/shared';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import {
	events,
	recordingAttempts,
	recordingFiles,
	recordings,
	schedules,
} from '../database/schema';
import { toProgressMessage } from '../events/progress-message';
import { createProgressThrottle } from '../events/progress-throttle';
import { recordingStatusEvent } from '../events/recording-events';
import { storageWarningEvent } from '../events/storage-events';
import { type AppLogger, categoryLogger } from '../logging/logger';
import { maskString } from '../logging/mask';
import { resolveStopDeadline, type StopDeadline } from '../recording/end-condition';
import type {
	RecordingEngine,
	RecordingExit,
	RecordingProcess,
	StopSignal,
} from '../recording/engine';
import { classifyExit, isAccessRestricted, summarizeStderr } from '../recording/exit-classifier';
import type { MediaPostProcessor } from '../recording/media-post-process';
import {
	createPsProcessInspector,
	isSameProcess,
	type ProcessInspector,
} from '../recording/process-identity';
import { recordingMetadataPatch, settleWithin } from '../recording/recording-metadata';
import { decideRecovery, needsInspection, ORPHAN_UNVERIFIED } from '../recording/recovery-policy';
import { DEFAULT_RETRY_POLICY, decideRetry } from '../recording/retry-policy';
import { assertTransition, canTransition, isTerminalStatus } from '../recording/status-transition';
import { resolveFinalStatus } from '../recording/stop-reason';
import type { CapacityStatus } from '../storage/capacity';
import { buildRecordingFileName } from '../storage/file-name';
import {
	ensureStorageLayout,
	placeIntoStorage,
	temporaryAttemptDirectory,
} from '../storage/layout';
import type { StorageMonitor } from '../storage/storage-monitor';
import { planQueue, type QueuedJob } from './queue-policy';

/**
 * 録画ワーカー（要件定義 §7.3、§7.5、§10.3）。
 * DB の queued ジョブを取得して録画エンジンで実行し、状態を DB に反映する。
 * Web API のリクエスト処理とは独立して動き、ブラウザを閉じても録画を続ける。
 */

type RecordingRow = typeof recordings.$inferSelect;

type RetryPolicyOptions = typeof DEFAULT_RETRY_POLICY;

type RecordingWorkerOptions = {
	db: AppDatabase;
	engine: RecordingEngine;
	logger: AppLogger;
	/**
	 * 録画データの保存先ルート（絶対パス、§8.2）。録画中は temporary/ に書き、
	 * 終了後に recordings/（完成）か partial/（部分）へ移す
	 */
	storageRoot: string;
	/** DB を確認する間隔（scheduler_interval、既定 1 秒） */
	pollIntervalMs?: number;
	/** 同時に実行する録画の上限（max_concurrent_recordings、既定 3）。配信開始を待っている間は数えない */
	maxConcurrent?: number;
	/** 配信開始を待つ yt-dlp の同時実行数の上限（max_concurrent_waiting_jobs、既定 5。FR-003） */
	maxConcurrentWaiting?: number;
	/**
	 * 配信開始を待つ最大時間（max_live_wait、既定 2 時間）。録画ごとの max_wait_seconds があればそちらを使う。
	 * waiting に入った時点から数え、過ぎても配信が始まらなければ missed にする（FR-003）
	 */
	maxLiveWaitMs?: number;
	/**
	 * 待機キューで待てる時間（missed_schedule_grace、既定 30 分）。
	 * 予約由来は予約の開始日時から、即時録画は登録日時から数え、超えたら missed にする（FR-008、§6.4）
	 */
	missedGraceMs?: number;
	/** 1 件の録画の最大録画時間（max_recording_duration、既定 24 時間）。実際の録画開始から数える */
	maxRecordingDurationMs?: number;
	retryPolicy?: RetryPolicyOptions;
	/** SIGINT を送ってから SIGKILL に切り替えるまでの時間（graceful_stop_timeout、既定 30 秒） */
	gracefulStopTimeoutMs?: number;
	/** プロセス開始時刻の取得（既定は ps）。テストで差し替える */
	processInspector?: ProcessInspector;
	/** 保存先の空き容量の監視（§8.4、§8.5）。省略すると容量を確かめない */
	storage?: Pick<StorageMonitor, 'current'>;
	/** 状態の変化と進捗を SSE へ流す（§14） */
	publish?: (event: ServerEvent) => void;
	/**
	 * 録画後の処理（FFprobe の検証と、残った形式別ファイルの結合。§7.7）。
	 * 省略すると検証せず、ファイルは unverified のまま残る
	 */
	postProcessor?: MediaPostProcessor;
	/** 進捗を通知する最短の間隔（progress_update_interval、既定 1 秒） */
	progressIntervalMs?: number;
	/**
	 * 動画のメタデータの取得（固定の oEmbed エンドポイント、§15.6）。録画が始まったときにタイトルが無ければ取得し、
	 * ファイル名（§8.3）と履歴の表示に使う。省略すると取得しない
	 */
	metadata?: { resolve(videoId: string): Promise<VideoMetadata | null> };
	/**
	 * 配信がすでに終わっているかの確認（yt-dlp で動画の live_status を問い合わせる、§7.5）。
	 * 録画を始めた試行が動画ファイルを残して異常終了したときに、再試行の前に 1 回だけ使う。
	 * 終わっていれば配信終了（stream_ended）として扱い、配信後のアーカイブを取り直さない。省略すると確かめない
	 */
	streamEndChecker?: {
		hasStreamEnded(videoId: string, signal: AbortSignal): Promise<boolean | null>;
	};
	/** 終了処理で、メタデータの取得の完了を待つ最長の時間（既定 10 秒。取得側にもタイムアウトがある） */
	metadataWaitMs?: number;
	/**
	 * 再起動時の復旧で、前回の録画プロセスのグループへシグナルを送る（既定は process.kill(-pgid)）。
	 * 自分の子プロセスではないため、録画エンジンを経由できない。テストで差し替える
	 */
	signalProcessGroup?: (processGroupId: number, signal: 'SIGINT' | 'SIGKILL') => void;
	/** 再起動時の復旧で、前回の録画プロセスへ SIGKILL を送った後に終了を待つ時間（既定 5 秒） */
	orphanKillWaitMs?: number;
	/** プロセスグループが残っているか（既定は process.kill(-pgid, 0)）。テストで差し替える */
	isProcessGroupAlive?: (processGroupId: number) => boolean;
	/** 再起動時の復旧で、前回の録画プロセスの終了を確かめる間隔（既定 500 ミリ秒） */
	recoveryPollIntervalMs?: number;
	now?: () => Date;
	newId?: () => string;
};

export type RecordingWorker = {
	/**
	 * 定期的な取得を始める。最初に、前回の起動で実行中だったジョブを復旧する（recover）。
	 * 復旧が終わるまで新しいジョブは取得しない
	 */
	start(): void;
	/**
	 * 再起動時の復旧（§17.1〜17.3）。実行中として記録されたジョブの録画プロセスを照合し、
	 * 残っていれば止め、ファイルを残したまま interrupted として確定させる。start() が最初に呼ぶ。
	 * 復旧の間は新しいジョブを取得しない。2 回目以降の呼び出しは最初の復旧の完了を待つだけ
	 */
	recover(): Promise<void>;
	/** 待たずに 1 回取得する（録画要求の登録直後など） */
	tick(): void;
	/**
	 * 利用者の停止要求を録画プロセスへ伝える（FR-007）。DB は停止 API が stopping にしてから呼ぶ。
	 * SIGINT を送り、猶予時間内に終わらなければ SIGKILL を送る
	 */
	requestStop(id: string): Promise<void>;
	/** 実行中（再試行待ちを含む）の録画ジョブの ID。容量監視が結合の作業領域を見積もるのに使う */
	activeRecordingIds(): string[];
	/** 新しいジョブの取得をやめ、実行中の録画プロセスを止めて終了を待つ */
	shutdown(): Promise<void>;
};

export function createRecordingWorker(options: RecordingWorkerOptions): RecordingWorker {
	const { db, engine } = options;
	const logger = categoryLogger(options.logger, 'recording');
	const pollIntervalMs = options.pollIntervalMs ?? 1_000;
	const maxConcurrent = options.maxConcurrent ?? 3;
	const maxConcurrentWaiting = options.maxConcurrentWaiting ?? 5;
	const maxLiveWaitMs = options.maxLiveWaitMs ?? 2 * 60 * 60_000;
	/** 配信開始を待っている（yt-dlp が待機中で、まだ録画を始めていない）ジョブ。録画の枠ではなく待機の枠で数える */
	const waitingJobs = new Set<string>();
	/** 最大待機時間を過ぎたため止めたジョブ。終了後に missed にする */
	const liveWaitExpired = new Set<string>();
	/**
	 * 配信開始を待つ期限（ミリ秒の時刻）。最初に waiting に入った時点から数え、
	 * 配信開始前に再試行で起動し直しても引き継ぐ（FR-003）
	 */
	const liveWaitDeadlines = new Map<string, number>();
	const missedGraceMs = options.missedGraceMs ?? 30 * 60_000;
	const maxRecordingDurationMs = options.maxRecordingDurationMs ?? 24 * 60 * 60_000;
	const retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
	const gracefulStopTimeoutMs = options.gracefulStopTimeoutMs ?? 30_000;
	const now = options.now ?? (() => new Date());
	const newId = options.newId ?? randomUUID;
	const { storageRoot, postProcessor } = options;
	/** サーバーの終了処理で、録画後の処理（FFmpeg・FFprobe）を止める */
	const postProcessAbort = new AbortController();
	/** 録画プロセスを持たない確定（finalizeWithoutProcess）の完了。終了処理で待つ */
	const detachedFinalizations = new Set<Promise<void>>();
	/** 録画開始時に始めたメタデータの取得（録画 ID ごと）。ファイルを保存先へ移す前に待つ */
	const metadataFetches = new Map<string, Promise<void>>();
	/** 一度でもメタデータの取得を始めた録画 ID。終了処理で取得し直すかの判断に使い、確定時に外す */
	const metadataRequested = new Set<string>();
	const metadataWaitMs = options.metadataWaitMs ?? 10_000;
	ensureStorageLayout(storageRoot);

	const running = new Map<string, Promise<void>>();
	const processes = new Map<string, RecordingProcess>();
	/** 録画プロセスの OS 上の開始時刻（PID の再利用で別のプロセスへシグナルを送らないため） */
	const processStartTimes = new Map<string, Date | null>();
	/** SIGINT の後、猶予時間が過ぎたら SIGKILL を送るタイマー */
	const killTimers = new Map<string, NodeJS.Timeout>();
	/** SIGINT を送った（または送ろうとしている）プロセス */
	const stopSignaled = new WeakSet<RecordingProcess>();
	const processInspector = options.processInspector ?? createPsProcessInspector();
	/** 通知の失敗で録画処理を止めない */
	function publish(event: ServerEvent | null): void {
		if (!event || !options.publish) return;
		try {
			options.publish(event);
		} catch (error) {
			logger.warn(
				{ err: error, errorCode: 'EVENT_PUBLISH_FAILED' },
				'イベントの通知に失敗しました',
			);
		}
	}
	const progress = createProgressThrottle({
		intervalMs: options.progressIntervalMs,
		emit: (recordingId, message) =>
			publish({ type: 'recording.progress', data: { recordingId, message } }),
	});
	const retryTimers = new Map<string, NodeJS.Timeout>();
	/** 待機時間が過ぎたが、同時実行数の上限で起動を見送った再試行（古い順） */
	const pendingRetries: string[] = [];
	let pollTimer: NodeJS.Timeout | undefined;
	/** 保存先の空き容量が不足しているか（切り替わりの記録に使う） */
	let storageLow = false;
	/** 保存先の空き容量を確かめられない状態か（ログを切り替わりのときだけ出すため） */
	let storageCheckFailing = false;
	let shuttingDown = false;
	/** 起動時の復旧の最中か。復旧が済むまで新しいジョブを取得しない（二重起動を防ぐ、§17.2） */
	let recovering = false;

	function load(id: string): RecordingRow | undefined {
		return db.select().from(recordings).where(eq(recordings.id, id)).get();
	}

	function recordEvent(
		recordingId: string,
		eventType: string,
		payload: unknown,
		severity = 'info',
	): void {
		db.insert(events)
			.values({
				id: newId(),
				recordingId,
				eventType,
				severity,
				payload: JSON.stringify(payload),
				createdAt: now(),
			})
			.run();
	}

	/** 現在のステータスから to へ遷移させる。並行して状態が変わっていた場合は false を返す */
	function transition(id: string, to: RecordingStatus, patch: Partial<RecordingRow> = {}): boolean {
		const changed = db.transaction((tx) => {
			const current = tx.select().from(recordings).where(eq(recordings.id, id)).get();
			if (!current) return false;
			assertTransition(current.status, to);
			const result = tx
				.update(recordings)
				.set({ ...patch, status: to, updatedAt: now() })
				.where(and(eq(recordings.id, id), eq(recordings.status, current.status)))
				.run();
			if (result.changes !== 1) return false;
			tx.insert(events)
				.values({
					id: newId(),
					recordingId: id,
					eventType: 'recording.status_changed',
					severity: 'info',
					payload: JSON.stringify({ from: current.status, to }),
					createdAt: now(),
				})
				.run();
			return true;
		});
		if (changed) publish(recordingStatusEvent(id, to));
		return changed;
	}

	/** 待機キュー（queued）のジョブを、取得方針の判定に必要な項目とともに読む */
	function loadQueued(): QueuedJob[] {
		return db
			.select({
				id: recordings.id,
				scheduleId: recordings.scheduleId,
				scheduledAt: schedules.scheduledAt,
				requestedAt: recordings.requestedAt,
				endType: recordings.endType,
				endAt: recordings.endAt,
				waitForLive: recordings.waitForLive,
			})
			.from(recordings)
			.leftJoin(schedules, eq(recordings.scheduleId, schedules.id))
			.where(eq(recordings.status, 'queued'))
			.all();
	}

	/** 指定した queued ジョブを取得し、起動準備の状態にする。並行して状態が変わっていれば undefined */
	function claim(id: string): RecordingRow | undefined {
		return db.transaction((tx) => {
			const job = tx
				.select()
				.from(recordings)
				.where(and(eq(recordings.id, id), eq(recordings.status, 'queued')))
				.get();
			if (!job) return undefined;
			// 配信開始待ちは yt-dlp の待機機能を使うため、待機中も子プロセスとして起動する（§29.4）
			// yt-dlp への待機オプション（--wait-for-video）と最大待機時間の制御は #37（実機検証後）で追加する
			const next: RecordingStatus = job.waitForLive ? 'waiting' : 'starting';
			assertTransition(job.status, next);
			const changed = tx
				.update(recordings)
				.set({ status: next, updatedAt: now() })
				.where(and(eq(recordings.id, job.id), eq(recordings.status, 'queued')))
				.run().changes;
			if (changed !== 1) return undefined;
			tx.insert(events)
				.values({
					id: newId(),
					recordingId: job.id,
					eventType: 'recording.status_changed',
					severity: 'info',
					payload: JSON.stringify({ from: 'queued', to: next }),
					createdAt: now(),
				})
				.run();
			return { ...job, status: next };
		});
	}

	/** 待機期限を過ぎたジョブを missed にする。録画プロセスは起動していないため、ファイルは無い */
	function expire(id: string, reason: 'end_passed' | 'wait_expired'): void {
		// 容量不足で起動を保留している間に期限を過ぎた場合は、その原因が分かるように記録する
		const storageHeld = reason === 'wait_expired' && storageLow;
		const expired = transition(id, 'missed', {
			errorCode:
				reason === 'end_passed'
					? 'END_TIME_PASSED'
					: storageHeld
						? 'STORAGE_FULL'
						: 'QUEUE_WAIT_EXPIRED',
			errorMessage:
				reason === 'end_passed'
					? '録画を開始する前に終了時刻を過ぎたため、実行しませんでした'
					: storageHeld
						? '保存先の空き容量が不足している間に待機期限を過ぎたため、実行しませんでした'
						: `待機キューに入ってから ${Math.round(missedGraceMs / 60_000)} 分以内に開始できなかったため、実行しませんでした`,
			finishedAt: now(),
		});
		if (!expired) return;
		// finalize で終わったジョブと同じく、終了したことを記録する
		recordEvent(id, 'recording.finished', { status: 'missed', reason });
		logger.warn(
			{ recordingId: id, reason },
			reason === 'end_passed'
				? '終了時刻を過ぎた録画ジョブを missed にしました'
				: '待機期限を過ぎた録画ジョブを missed にしました',
		);
	}

	/** 起動済みの録画と再試行を待っているジョブの数。再試行を待つジョブの枠を新しいジョブに渡さない */
	function occupiedSlots(): number {
		return recordingCount() + retryTimers.size + pendingRetries.length;
	}

	/** 録画の枠を使っている起動済みのジョブの数（配信開始を待っているジョブは除く） */
	function recordingCount(): number {
		return running.size - waitingJobs.size;
	}

	/**
	 * stopping にしたジョブの録画プロセスを止める（FR-007、§7.2）。
	 * 再試行の待機中なら再試行を取りやめて確定させる。起動準備中のジョブは、プロセスの起動直後に止める（runAttempt）
	 */
	async function stopJob(id: string): Promise<void> {
		if (processes.has(id)) {
			await signalStop(id);
			return;
		}
		const retryTimer = retryTimers.get(id);
		const pendingIndex = pendingRetries.indexOf(id);
		if (retryTimer || pendingIndex !== -1) {
			if (retryTimer) clearTimeout(retryTimer);
			retryTimers.delete(id);
			if (pendingIndex !== -1) pendingRetries.splice(pendingIndex, 1);
			try {
				finalizeWithoutProcess(id);
			} catch (error) {
				logger.error(
					{ err: error, recordingId: id, errorCode: 'STOP_FAILED' },
					'停止の確定に失敗しました',
				);
				failUnexpectedly(id);
			}
		}
	}

	/**
	 * プロセスが自分で終わったときの停止理由。期限を過ぎてから取得の周期で止める前に、
	 * 障害やプロセスの終了が起きた場合は、終了条件に達したことを優先する（stop-reason.ts の優先順位）
	 */
	function effectiveExitReason(job: RecordingRow, observed: StopReason): StopReason {
		if (job.stopReason !== null || shuttingDown) return observed;
		if (!['network_error', 'process_error', 'unknown'].includes(observed)) return observed;
		const deadline = stopDeadlineOf(job);
		if (!deadline || deadline.at.getTime() > now().getTime()) return observed;
		return deadline.reason;
	}

	/** scheduleRetry が errorCode に残した、再試行のきっかけになった障害の理由 */
	function previousFailureReason(job: RecordingRow): StopReason | null {
		const reason = job.errorCode?.toLowerCase();
		return reason && (STOP_REASONS as readonly string[]).includes(reason)
			? (reason as StopReason)
			: null;
	}

	/** 終了条件・最大録画時間による停止の対象になる状態 */
	const ENFORCED_STATUSES: readonly RecordingStatus[] = [
		'waiting',
		'starting',
		'recording',
		'retrying',
	];

	function stopDeadlineOf(job: RecordingRow): StopDeadline | null {
		return resolveStopDeadline({
			endType: job.endType,
			endAt: job.endAt,
			durationSeconds: job.durationSeconds,
			recordingStartedAt: job.startedAt,
			maxRecordingDurationMs,
		});
	}

	/**
	 * 止める時刻を過ぎていれば、停止理由を記録して stopping にし、停止処理（stopJob）で止める（FR-004）。
	 * 停止理由は停止を始めた時点で確定させ、プロセスの終了の仕方で上書きしない。
	 * stop_requested_at も記録し、止めたジョブを自動で再試行しないようにする。止めた場合は true
	 */
	function stopIfDeadlinePassed(id: string): boolean {
		const job = load(id);
		if (!job || !ENFORCED_STATUSES.includes(job.status)) return false;
		const deadline = stopDeadlineOf(job);
		if (!deadline || deadline.at.getTime() > now().getTime()) return false;
		// 再試行を待っているジョブは、障害で録画が途切れたまま期限を迎えた。終了条件による正常な停止として
		// 記録せず、再試行を取りやめて直前の障害の理由で確定させる（decideRetry が再試行しない場合と同じ扱い）
		const stopReason =
			job.status === 'retrying' ? (previousFailureReason(job) ?? 'unknown') : deadline.reason;
		return beginStop(
			job,
			stopReason,
			job.status === 'retrying'
				? '再試行を待つ間に終了条件に達したため、再試行を取りやめます'
				: '終了条件に達したため録画を停止します',
			{ deadlineReason: deadline.reason },
		);
	}

	/**
	 * 停止理由と stop_requested_at を記録して stopping にし、停止処理（stopJob）で止める。
	 * 停止理由は停止を始めた時点で確定させ、プロセスの終了の仕方で上書きしない。止めた場合は true
	 */
	function beginStop(
		job: RecordingRow,
		stopReason: StopReason,
		message: string,
		logFields: Record<string, unknown> = {},
	): boolean {
		const { id } = job;
		const stopped = transition(id, 'stopping', {
			stopReason,
			stopRequestedAt: now(),
		});
		if (!stopped) return false;
		logger.info({ ...logFields, recordingId: id, stopReason }, message);
		// 再試行の起動を取りやめたジョブ（restart から呼ばれた場合）は、プロセスも待機も無いのでここで確定させる
		const idleRetry =
			job.status === 'retrying' &&
			!retryTimers.has(id) &&
			!pendingRetries.includes(id) &&
			!running.has(id);
		if (idleRetry) {
			finalizeWithoutProcess(id);
			return true;
		}
		void stopJob(id).catch((error) => {
			logger.error(
				{ err: error, recordingId: id, errorCode: 'STOP_FAILED' },
				'録画の停止に失敗しました',
			);
		});
		return true;
	}

	/** 実行中・再試行待ちのジョブの ID */
	function activeJobIds(): Set<string> {
		return new Set([...running.keys(), ...retryTimers.keys(), ...pendingRetries]);
	}

	/**
	 * 空き容量が不足したら、実行中の録画を disk_full で正常に終わらせる（§8.5）。
	 * 停止処理（SIGINT）を通すので、yt-dlp は書きかけのファイルを閉じてから終わる
	 */
	function stopAllForDiskFull(): void {
		for (const id of activeJobIds()) {
			try {
				const job = load(id);
				if (!job || !ENFORCED_STATUSES.includes(job.status)) continue;
				beginStop(job, 'disk_full', '保存先の空き容量が不足したため録画を停止します');
			} catch (error) {
				logger.error(
					{ err: error, recordingId: id, errorCode: 'STOP_FAILED' },
					'容量不足による停止に失敗しました',
				);
			}
		}
	}

	/**
	 * 保存先の空き容量（storage_check_interval より新しい値は使い回す）。
	 * 確かめられなければ null。失敗と回復は状態が切り替わったときだけ記録する
	 */
	function readCapacity(): CapacityStatus | null {
		if (!options.storage) return null;
		try {
			const status = options.storage.current();
			if (storageCheckFailing) {
				storageCheckFailing = false;
				logger.info('保存先の空き容量を確かめられるようになりました');
			}
			noteCapacity(status);
			return status;
		} catch (error) {
			if (!storageCheckFailing) {
				storageCheckFailing = true;
				logger.error(
					{ err: error, errorCode: 'STORAGE_CHECK_FAILED' },
					'保存先の空き容量を確かめられませんでした。確かめられるまで新しい録画を始めません',
				);
			}
			return null;
		}
	}

	/** 容量不足になったとき（切り替わりの 1 回だけ）events に記録し、SSE で知らせる（§8.5） */
	function noteCapacity(status: CapacityStatus): void {
		if (status.ok) {
			if (storageLow) logger.info('保存先の空き容量が回復しました');
			storageLow = false;
			return;
		}
		if (storageLow) return;
		storageLow = true;
		logger.warn(
			{ freeBytes: status.freeBytes, requiredBytes: status.requiredBytes },
			'保存先の空き容量が不足しています。新しい録画を始めません',
		);
		try {
			db.insert(events)
				.values({
					id: newId(),
					eventType: 'storage.insufficient',
					severity: 'error',
					payload: JSON.stringify({
						freeBytes: status.freeBytes,
						requiredBytes: status.requiredBytes,
						minimumFreeBytes: status.minimumFreeBytes,
						workingBytes: status.workingBytes,
					}),
					createdAt: now(),
				})
				.run();
		} catch (error) {
			logger.error(
				{ err: error, errorCode: 'EVENT_RECORD_FAILED' },
				'容量不足の記録に失敗しました',
			);
		}
		publish(storageWarningEvent(status));
	}

	/** 録画（再試行を含む）を始めてよいか。容量を確かめられなければ、録画データを守るため始めない */
	function canStartRecording(status: CapacityStatus | null): boolean {
		if (!options.storage) return true;
		return status?.ok === true;
	}

	/** 実行中・再試行待ちのジョブの終了条件を確かめる（取得の周期ごと） */
	function enforceStopDeadlines(): void {
		for (const id of activeJobIds()) {
			try {
				stopIfDeadlinePassed(id);
			} catch (error) {
				logger.error(
					{ err: error, recordingId: id, errorCode: 'END_CONDITION_FAILED' },
					'終了条件の確認に失敗しました',
				);
			}
		}
	}

	function tick(): void {
		if (shuttingDown || recovering) return;
		enforceStopDeadlines();
		const capacity = readCapacity();
		// 最低空き容量を下回ったら、実行中の録画を止める（§8.5）
		if (capacity?.belowMinimum) stopAllForDiskFull();
		const canStart = canStartRecording(capacity);
		// 再試行を新しいジョブより先に起動する
		while (canStart && recordingCount() < maxConcurrent && pendingRetries.length > 0) {
			const id = pendingRetries.shift();
			if (id) restart(id);
		}
		let plan: ReturnType<typeof planQueue>;
		let waitForLiveById: Map<string, boolean>;
		try {
			const queued = loadQueued();
			waitForLiveById = new Map(queued.map((job) => [job.id, job.waitForLive]));
			plan = planQueue(queued, {
				now: now(),
				availableSlots: maxConcurrent - occupiedSlots(),
				// 待機の枠を超えた配信開始待ちのジョブは queued のまま待つ（FR-003）
				availableWaitingSlots: maxConcurrentWaiting - waitingJobs.size,
				missedGraceMs,
			});
		} catch (error) {
			logger.error({ err: error, errorCode: 'CLAIM_FAILED' }, '録画ジョブの取得に失敗しました');
			return;
		}
		// 1 件の失敗で他のジョブの判定や起動を止めない
		for (const { id, reason } of plan.expired) {
			try {
				expire(id, reason);
			} catch (error) {
				logger.error(
					{ err: error, recordingId: id, errorCode: 'QUEUE_EXPIRE_FAILED' },
					'待機期限を過ぎた録画ジョブの記録に失敗しました',
				);
			}
		}
		// 録画を始める前に、その時点の空き容量を確かめる。不足していれば queued のまま待たせる（§8.5）
		if (!canStart) return;
		let skipped = false;
		for (const id of plan.launch) {
			const full = waitForLiveById.get(id)
				? waitingJobs.size >= maxConcurrentWaiting
				: occupiedSlots() >= maxConcurrent;
			if (full) continue;
			let job: RecordingRow | undefined;
			try {
				job = claim(id);
			} catch (error) {
				logger.error({ err: error, errorCode: 'CLAIM_FAILED' }, '録画ジョブの取得に失敗しました');
				return;
			}
			if (job) launch(job);
			else skipped = true;
		}
		// 取消などで取得できなかったジョブがあれば、空いた枠を次の候補ですぐに埋める。
		// 取得できなかったジョブは queued ではなくなっているため、繰り返しても必ず終わる
		if (skipped) queueMicrotask(tick);
	}

	function launch(job: RecordingRow): void {
		// 配信開始を待つジョブは、録画を始めるまで待機の枠で数える（同期的に数え、続く起動の判定に反映する）
		// 配信開始前の再試行（starting で起動し直す）も、録画を始めるまでは待機として扱う
		const stillWaiting =
			job.status === 'waiting' ||
			(job.waitForLive && job.startedAt === null && liveWaitDeadlines.has(job.id));
		if (stillWaiting) {
			waitingJobs.add(job.id);
			if (!liveWaitDeadlines.has(job.id)) {
				const limitMs = job.maxWaitSeconds !== null ? job.maxWaitSeconds * 1_000 : maxLiveWaitMs;
				liveWaitDeadlines.set(job.id, now().getTime() + limitMs);
			}
		}
		const promise = runAttempt(job)
			.catch((error) => {
				logger.error(
					{ err: error, recordingId: job.id, errorCode: 'WORKER_ERROR' },
					'録画処理で例外が発生しました',
				);
				failUnexpectedly(job.id);
			})
			.finally(() => {
				running.delete(job.id);
				waitingJobs.delete(job.id);
				liveWaitExpired.delete(job.id);
				// 再試行を待つ間は期限を残し、それ以外（確定・録画開始後）は消す
				if (load(job.id)?.status !== 'retrying') liveWaitDeadlines.delete(job.id);
				tick();
			});
		running.set(job.id, promise);
	}

	/**
	 * 想定外の例外で処理が中断したジョブを failed に確定させる。
	 * 中間状態のまま残すと、同じ動画を再登録できなくなるため（§9.11）。
	 */
	function failUnexpectedly(id: string): void {
		try {
			const current = load(id);
			if (!current || isTerminalStatus(current.status)) return;
			if (canTransition(current.status, 'failed')) {
				transition(id, 'failed', {
					stopReason: current.stopReason ?? 'process_error',
					errorCode: 'WORKER_ERROR',
					errorMessage: '録画処理で内部エラーが発生しました',
					finishedAt: now(),
				});
			}
			db.update(recordingAttempts)
				.set({ status: 'failed', finishedAt: now() })
				.where(and(eq(recordingAttempts.recordingId, id), eq(recordingAttempts.status, 'running')))
				.run();
			placeFiles(id, { completed: false });
		} catch (error) {
			logger.error(
				{ err: error, recordingId: id, errorCode: 'WORKER_ERROR' },
				'録画ジョブを failed に確定できませんでした',
			);
		}
	}

	/**
	 * 最初に送る停止シグナル。配信開始を待っていて録画を始めていない間だけ SIGTERM にする。
	 * 停止要求を受けた時点で status は stopping に変わるため、DB ではなく待機中のジョブの集合で判断する
	 */
	function stopSignalFor(id: string): StopSignal {
		return waitingJobs.has(id) ? 'SIGTERM' : 'SIGINT';
	}

	/**
	 * 録画プロセスへ SIGINT を送り、猶予時間内に終わらなければ SIGKILL を送る（FR-007、§29.4）。
	 * 配信開始の待機中（waiting）は SIGTERM を送る。yt-dlp は待機中の SIGINT では終わらず、
	 * 配信を確かめ直して待ち続ける（`[wait] Interrupted by user`）。待機中はファイルを書いていないので、
	 * SIGTERM ですぐ終わらせてよい（§7.2）。
	 * シグナルの前に PID とプロセス開始時刻を照合し、一致しなければ送らない（§7.2）
	 */
	async function signalStop(id: string): Promise<boolean> {
		const process = processes.get(id);
		// 開始時刻の記録前は送らない（記録の直後に runAttempt が停止要求と終了処理を確かめて送る）
		if (!process || !processStartTimes.has(id)) return false;
		// 照合を待つ間に届いた重複の停止要求で、シグナルを二重に送らない
		if (stopSignaled.has(process)) return false;
		stopSignaled.add(process);
		if (!(await verifyProcess(id, process))) {
			stopSignaled.delete(process);
			return false;
		}
		// 照合の間にプロセスが終了していれば何もしない
		if (processes.get(id) !== process) return false;
		process.signal(stopSignalFor(id));
		const timer = setTimeout(async () => {
			if (processes.get(id) !== process) return;
			if (await verifyProcess(id, process)) {
				logger.warn({ recordingId: id }, '猶予時間内に終了しないため SIGKILL を送ります');
				process.signal('SIGKILL');
			}
		}, gracefulStopTimeoutMs);
		killTimers.set(id, timer);
		return true;
	}

	/**
	 * シグナルを送ってよいプロセスかを確かめる（§7.2）。
	 * - 開始時刻を取得できた場合は、起動時に記録した開始時刻と照合し、一致しなければ送らない
	 * - プロセスが無ければ送らない
	 * - ps 自体が失敗した場合は、回収前の ChildProcess を根拠にする。
	 *   子プロセスは回収（wait）されるまで PID が再利用されず、エンジンは回収済みのプロセスにシグナルを送らない
	 */
	async function verifyProcess(id: string, process: RecordingProcess): Promise<boolean> {
		if (process.pid === null) return false;
		const recorded = processStartTimes.get(id) ?? null;
		const inspection = await processInspector.inspect(process.pid);
		if (inspection.state === 'not_found') return false;
		if (inspection.state === 'running' && recorded) {
			if (isSameProcess(recorded, inspection.startedAt)) return true;
			logger.error(
				{ recordingId: id, pid: process.pid, errorCode: 'PROCESS_MISMATCH' },
				'プロセス開始時刻が一致しないため、シグナルを送りません',
			);
			return false;
		}
		logger.warn(
			{ recordingId: id, pid: process.pid, errorCode: 'PROCESS_START_TIME_UNKNOWN' },
			'プロセス開始時刻を照合できないため、子プロセスのハンドルで同一性を確かめます',
		);
		return true;
	}

	/** 起動直後のプロセス開始時刻を記録する。ps が一時的に失敗した場合は数回やり直す */
	async function recordStartTime(pid: number): Promise<Date | null> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const inspection = await processInspector.inspect(pid);
			if (inspection.state === 'running') return inspection.startedAt;
			if (inspection.state === 'not_found') return null;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		logger.warn(
			{ pid, errorCode: 'PROCESS_INSPECTION_FAILED' },
			'プロセス開始時刻を取得できません',
		);
		return null;
	}

	/** 再試行の待機中など、プロセスが無い状態で停止要求を受けたジョブを確定させる */
	function finalizeWithoutProcess(id: string): void {
		const job = load(id);
		if (job?.status !== 'stopping') return;
		const lastAttempt = db
			.select()
			.from(recordingAttempts)
			.where(eq(recordingAttempts.recordingId, id))
			.orderBy(desc(recordingAttempts.attemptNumber))
			.limit(1)
			.get();
		// 通常の終了と同じく、最後の試行のファイルで判定する（placeFiles が recordings/ に置く対象と揃える）
		const hasValidFile = db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.recordingId, id))
			.all()
			.some((file) => file.fileType === 'video' && file.attemptId === lastAttempt?.id);
		const finalizing = finalize(job, 'user_requested', {
			attemptId: lastAttempt?.id ?? '',
			hasValidFile,
			recordingStarted: job.startedAt !== null,
			errorMessage: null,
		})
			.catch((error: unknown) => {
				logger.error(
					{ err: error, recordingId: id, errorCode: 'FINALIZE_FAILED' },
					'録画の最終状態を記録できませんでした',
				);
				failUnexpectedly(id);
			})
			.finally(() => detachedFinalizations.delete(finalizing));
		// 終了処理（shutdown）が、結合・検証を含む確定の完了を待てるようにする
		detachedFinalizations.add(finalizing);
	}

	async function runAttempt(job: RecordingRow): Promise<void> {
		// 利用者の再実行（retry API）では retryCount を 0 に戻すため、既存の試行の続き番号にする
		const lastAttemptNumber =
			db
				.select({ attemptNumber: recordingAttempts.attemptNumber })
				.from(recordingAttempts)
				.where(eq(recordingAttempts.recordingId, job.id))
				.orderBy(desc(recordingAttempts.attemptNumber))
				.limit(1)
				.get()?.attemptNumber ?? 0;
		const attemptNumber = lastAttemptNumber + 1;
		const jobLogger = logger.child({
			recordingId: job.id,
			scheduleId: job.scheduleId ?? undefined,
		});
		const outputDirectory = temporaryAttemptDirectory(storageRoot, job.id, attemptNumber);
		mkdirSync(outputDirectory, { recursive: true });

		const attemptId = newId();
		db.insert(recordingAttempts)
			.values({
				id: attemptId,
				recordingId: job.id,
				attemptNumber,
				status: 'running',
				startedAt: now(),
			})
			.run();

		let recordingStarted = job.startedAt !== null;
		let spawnFailed = false;
		let exit: RecordingExit;
		let liveWaitTimer: NodeJS.Timeout | undefined;
		try {
			const process = engine.start({
				recordingId: job.id,
				videoId: job.videoId,
				quality: job.requestedQuality,
				// 前の試行が結合済みの動画を残していれば、再試行では配信の最初から取り直さず、今の時点から続きを取る。
				// 取り直すと前の試行と同じ範囲をもう一度取得し、長い配信では続きの録画が大きく遅れる（§10.4）
				liveFromStart: job.liveFromStart && !hasVideoFromEarlierAttempt(job.id),
				// 配信開始待ちは yt-dlp の待機機能を使い、アプリ側でポーリングしない（FR-003、§29.4）
				waitForLive: job.waitForLive,
				outputTemplate: path.join(outputDirectory, '%(id)s.%(ext)s'),
				workingDirectory: outputDirectory,
			});
			processes.set(job.id, process);
			if (waitingJobs.has(job.id)) {
				const limitMs = Math.max(0, (liveWaitDeadlines.get(job.id) ?? 0) - now().getTime());
				liveWaitTimer = setTimeout(() => {
					if (recordingStarted || !waitingJobs.has(job.id)) return;
					// 最大待機時間までに配信が始まらなかった。待機をやめ、終了後に missed にする（FR-003）
					liveWaitExpired.add(job.id);
					jobLogger.warn({ limitMs }, '最大待機時間を過ぎたため、配信開始の待機をやめます');
					// 利用者の停止と同じ手順（プロセスの照合、待機中なので SIGTERM、猶予後の SIGKILL）で止める（§7.2）
					void signalStop(job.id);
				}, limitMs);
			}
			// 出力行には保存先のパスや URL が含まれるため、進捗行だけを通し、念のためマスクもする
			process.onProgress((line) => {
				try {
					const message = toProgressMessage(line);
					if (message !== null) progress.push(job.id, maskString(message));
				} catch (error) {
					jobLogger.warn({ err: error, errorCode: 'PROGRESS_FAILED' }, '進捗の通知に失敗しました');
				}
			});

			// readline のイベントから同期的に呼ばれるため、例外を外へ投げない（投げるとサーバーが落ちる）
			process.onRecordingStarted(() => {
				recordingStarted = true;
				// 録画を始めたら待機の枠を空け、録画の枠で数える
				// 待機中の配信が始まった場合は、録画の上限を超えても録画を続ける（配信の取り逃しを避ける。FR-003）
				waitingJobs.delete(job.id);
				liveWaitDeadlines.delete(job.id);
				clearTimeout(liveWaitTimer);
				try {
					const current = load(job.id);
					if (current && canTransition(current.status, 'recording')) {
						transition(job.id, 'recording', { startedAt: current.startedAt ?? now() });
						jobLogger.info('録画を開始しました');
					}
				} catch (error) {
					jobLogger.error(
						{ err: error, errorCode: 'STATUS_UPDATE_FAILED' },
						'録画開始の記録に失敗しました',
					);
				}
				// 命名に使うタイトルは録画開始の時点で取得する（§8.3）。待たずに進め、終了処理で待つ
				fetchMetadata(job.id, job.videoId);
			});
			if (process.pid !== null) {
				// 開始時刻を調べている間に落ちても、復旧でこのプロセスを照合できるよう PID を先に記録する
				db.update(recordingAttempts)
					.set({ processId: process.pid, processGroupId: process.pid })
					.where(eq(recordingAttempts.id, attemptId))
					.run();
				// 停止時の照合に使うため、OS 上のプロセス開始時刻を記録する（§7.2）
				const processStartedAt = await recordStartTime(process.pid);
				processStartTimes.set(job.id, processStartedAt);
				db.update(recordingAttempts)
					.set({ processId: process.pid, processGroupId: process.pid, processStartedAt })
					.where(eq(recordingAttempts.id, attemptId))
					.run();
				jobLogger.info({ pid: process.pid, attemptNumber }, '録画プロセスを起動しました');
				// 起動準備中に停止要求や終了処理が始まっていれば、ここで止める
				if (shuttingDown || load(job.id)?.status === 'stopping' || liveWaitExpired.has(job.id)) {
					void signalStop(job.id);
				}
			}
			exit = await process.exited;
		} catch (error) {
			// 実行ファイルが無いなど、起動自体に失敗した。再試行しても直らない
			spawnFailed = true;
			exit = {
				exitCode: null,
				signal: null,
				stderrTail: error instanceof Error ? error.message : String(error),
			};
		} finally {
			clearTimeout(liveWaitTimer);
			waitingJobs.delete(job.id);
			progress.clear(job.id);
			processes.delete(job.id);
			processStartTimes.delete(job.id);
			const killTimer = killTimers.get(job.id);
			if (killTimer) clearTimeout(killTimer);
			killTimers.delete(job.id);
		}

		// 利用者の停止で終わった試行は失敗として記録しない
		const stopRequested = (load(job.id)?.stopRequestedAt ?? null) !== null;
		const files = registerFiles(job.id, attemptId, outputDirectory);
		let stopReason = classifyExit(exit, { hostShutdown: shuttingDown });
		if (
			(stopReason === 'process_error' || stopReason === 'network_error') &&
			recordingStarted &&
			!stopRequested &&
			!spawnFailed &&
			!liveWaitExpired.has(job.id) &&
			files.some((file) => file.fileType === 'video') &&
			(await streamHasEnded(job.id, job.videoId))
		) {
			// 配信の終わり際に yt-dlp がエラーで終わることがある（「Did not get any data blocks」など）。
			// 配信がすでに終わっていれば、取れた動画で録画を終える（配信後のアーカイブを取り直さない）
			jobLogger.info({ exitCode: exit.exitCode }, '配信が終わっていたため、配信終了として扱います');
			stopReason = 'stream_ended';
		}
		const errorMessage =
			stopReason === 'stream_ended' ? null : maskString(summarizeStderr(exit.stderrTail) ?? '');
		db.update(recordingAttempts)
			.set({
				finishedAt: now(),
				exitCode: exit.exitCode,
				exitSignal: exit.signal,
				status: stopRequested ? 'stopped' : stopReason === 'stream_ended' ? 'succeeded' : 'failed',
				errorMessage: stopRequested ? null : errorMessage,
			})
			.where(eq(recordingAttempts.id, attemptId))
			.run();
		jobLogger.info(
			{ exitCode: exit.exitCode, signal: exit.signal, stopReason },
			'録画プロセスが終了しました',
		);

		const latest = load(job.id);
		if (!latest) return;
		const exitReason = effectiveExitReason(latest, stopReason);

		// 最大待機時間で止めたジョブは、止める間際に録画が始まっていても再試行しない
		const stoppedForLiveWait = liveWaitExpired.delete(job.id);
		// 最大待機時間を過ぎて止めたジョブは、録画を始めていなければ missed にする（FR-003）
		if (
			stoppedForLiveWait &&
			!recordingStarted &&
			!files.some((file) => file.fileType === 'video') &&
			canTransition(latest.status, 'missed')
		) {
			const limitSeconds = latest.maxWaitSeconds ?? Math.round(maxLiveWaitMs / 1_000);
			if (
				transition(job.id, 'missed', {
					errorCode: 'LIVE_WAIT_EXPIRED',
					errorMessage: `最大待機時間（${Math.round(limitSeconds / 60)} 分）までに配信が始まらなかったため、録画しませんでした`,
					finishedAt: now(),
				})
			) {
				placeFiles(job.id, { completed: false });
				recordEvent(job.id, 'recording.finished', {
					status: 'missed',
					reason: 'live_wait_expired',
				});
				return;
			}
		}

		// 認証要求・アクセス制限・削除・非公開は、回避せず再試行もしない（§7.5、FR-003）
		const accessRestricted = isAccessRestricted(exit.stderrTail);
		if (accessRestricted) jobLogger.warn('認証要求またはアクセス制限のため、再試行しません');

		if (!shuttingDown && !spawnFailed && !accessRestricted && !stoppedForLiveWait) {
			const decision = decideRetry(
				{
					retryCount: latest.retryCount,
					stopReason: exitReason,
					// 利用者の停止と終了条件による停止のどちらでも stop_requested_at を記録している
					userRequestedStop: latest.stopRequestedAt !== null,
					// 終了時刻・録画時間指定・最大録画時間のうち最も早い期限を越える再試行はしない
					deadlineAt: stopDeadlineOf(latest)?.at.getTime(),
					now: now().getTime(),
				},
				retryPolicy,
			);
			if (decision.retry && canTransition(latest.status, 'retrying')) {
				scheduleRetry(latest, decision.delayMs, exitReason, errorMessage);
				return;
			}
		}

		await finalize(latest, exitReason, {
			attemptId,
			hasValidFile: files.some((file) => file.fileType === 'video'),
			recordingStarted,
			errorMessage,
		});
	}

	function scheduleRetry(
		job: RecordingRow,
		delayMs: number,
		stopReason: StopReason,
		errorMessage: string | null,
	) {
		transition(job.id, 'retrying', {
			retryCount: job.retryCount + 1,
			errorCode: stopReason.toUpperCase(),
			errorMessage,
		});
		logger.warn({ recordingId: job.id, delayMs, stopReason }, '録画を再試行します');
		const timer = setTimeout(() => {
			retryTimers.delete(job.id);
			if (shuttingDown) return;
			if (recordingCount() >= maxConcurrent) {
				// 上限に空きができたら tick で起動する（FR-008）
				pendingRetries.push(job.id);
				return;
			}
			restart(job.id);
		}, delayMs);
		retryTimers.set(job.id, timer);
	}

	/** retrying のジョブを起動し直す。再試行では待機の有無にかかわらず starting から起動する */
	function restart(id: string): void {
		try {
			const latest = load(id);
			if (latest?.status !== 'retrying') return;
			// 再試行を待つ間に終了時刻などを過ぎていれば、起動し直さずに止める
			if (stopIfDeadlinePassed(id)) return;
			// 録画を始める前と同じく、空き容量を確かめる（§8.4）
			if (!canStartRecording(readCapacity())) {
				beginStop(latest, 'disk_full', '保存先の空き容量が不足しているため、再試行を取りやめます');
				return;
			}
			if (!transition(id, 'starting')) return;
			const restarted = load(id);
			if (restarted) launch(restarted);
		} catch (error) {
			logger.error(
				{ err: error, recordingId: id, errorCode: 'RETRY_FAILED' },
				'再試行の起動に失敗しました',
			);
			failUnexpectedly(id);
		}
	}

	async function finalize(
		job: RecordingRow,
		stopReason: StopReason,
		result: {
			attemptId: string;
			hasValidFile: boolean;
			recordingStarted: boolean;
			errorMessage: string | null;
		},
	): Promise<void> {
		const reason = job.stopReason ?? stopReason;
		// 再試行しないと決まってから結合と検証を行う（再録画を遅らせない。§7.7）。
		// その間は、遷移できれば processing にする。終わり方（failed など）にかかわらず検証する
		const beforePostProcess = load(job.id);
		if (
			postProcessor &&
			beforePostProcess &&
			(result.recordingStarted || result.hasValidFile) &&
			canTransition(beforePostProcess.status, 'processing')
		) {
			transition(job.id, 'processing');
		}
		const mergedAttempts = await mergeLeftoverFormats(job.id, job.videoId);
		await verifyFiles(job.id);
		// 前の試行が配信の途中まで録画して検証まで済んでいれば、その動画も有効なファイルに数える（§10.4）。
		// 再試行を利用者が止めた、再試行がファイルを残さず失敗した、などで録画全体を failed にしない
		const hasValidFile =
			result.hasValidFile ||
			mergedAttempts.has(result.attemptId) ||
			hasVerifiedVideoFromEarlierAttempt(job.id, result.attemptId);
		// 進捗行を出さずにファイルを書き終えた場合も、ファイルがあれば録画したとみなす
		const recordingStarted = result.recordingStarted || hasValidFile;
		const finalStatus = resolveFinalStatus({
			reason,
			hasValidFile,
			recordingStarted,
		});
		const completed = finalStatus === 'completed';
		const patch: Partial<RecordingRow> = {
			stopReason: reason,
			finishedAt: now(),
			errorCode: completed ? null : reason.toUpperCase(),
			errorMessage: completed
				? null
				: result.errorMessage || (hasValidFile ? null : '有効な録画ファイルが作成されませんでした'),
		};
		let current = load(job.id);
		if (!current) return;
		// waiting / starting のまま終わった録画は、ファイルがあれば recording を経由させる
		if (
			(finalStatus === 'completed' || finalStatus === 'partial') &&
			!canTransition(current.status, finalStatus) &&
			!canTransition(current.status, 'processing') &&
			canTransition(current.status, 'recording')
		) {
			transition(job.id, 'recording', { startedAt: current.startedAt ?? now() });
			current = load(job.id);
		}
		if (
			current &&
			!canTransition(current.status, finalStatus) &&
			canTransition(current.status, 'processing')
		) {
			transition(job.id, 'processing');
			current = load(job.id);
		}
		// 録画開始時に始めたタイトルの取得を待ってから名前を決める。終わらなければ従来の名前で置く（§8.3）
		if (recordingStarted) await waitForMetadata(job.id, job.videoId);
		metadataRequested.delete(job.id);
		// 状態を確定する前に、temporary/ のファイルを保存先へ移す
		placeFiles(job.id, { completed, finalAttemptId: result.attemptId });
		if (current && canTransition(current.status, finalStatus)) {
			if (transition(job.id, finalStatus, patch)) {
				// 再試行を使い切ったかは、録画ワーカーの判断（起動時の再試行の設定）をそのまま記録する（通知で使う）
				recordEvent(job.id, 'recording.finished', {
					status: finalStatus,
					stopReason: reason,
					retryCount: job.retryCount,
					retryExhausted:
						finalStatus === 'failed' &&
						retryPolicy.maxAttempts > 0 &&
						job.retryCount >= retryPolicy.maxAttempts,
				});
				return;
			}
		}
		if (current) {
			logger.error(
				{
					recordingId: job.id,
					from: current.status,
					to: finalStatus,
					errorCode: 'FINALIZE_FAILED',
				},
				'録画の最終状態を記録できませんでした',
			);
			failUnexpectedly(job.id);
		}
	}

	/**
	 * 配信がすでに終わっているかを確かめる（§7.5）。確かめられない・確認が失敗したときは false（従来どおり再試行する）。
	 * 例外を外へ投げない
	 */
	async function streamHasEnded(recordingId: string, videoId: string): Promise<boolean> {
		const checker = options.streamEndChecker;
		if (!checker) return false;
		try {
			return (await checker.hasStreamEnded(videoId, postProcessAbort.signal)) === true;
		} catch (error) {
			logger.warn(
				{ err: error, recordingId, errorCode: 'STREAM_END_CHECK_FAILED' },
				'配信が終わったかを確かめられませんでした',
			);
			return false;
		}
	}

	/**
	 * 録画が始まったときに、タイトルが無ければ動画のメタデータを取得して記録する（§8.3、§12.4）。
	 * 例外を外へ投げない。取得に失敗しても録画の状態は変えない。
	 * タイトルが null の行に限って更新し、すでにあるタイトルは上書きしない
	 */
	function fetchMetadata(recordingId: string, videoId: string): void {
		const resolver = options.metadata;
		if (!resolver || metadataFetches.has(recordingId)) return;
		try {
			if (load(recordingId)?.title != null) return;
		} catch (error) {
			logger.warn(
				{ err: error, recordingId, errorCode: 'METADATA_FETCH_FAILED' },
				'録画のタイトルを確かめられませんでした',
			);
			return;
		}
		metadataRequested.add(recordingId);
		// resolver が同期的に例外を投げても、Map への登録より先に後片付けが走らないよう、次の処理として呼ぶ
		const fetching: Promise<void> = Promise.resolve()
			.then(async () => {
				const fetched = await resolver.resolve(videoId);
				saveMetadata(recordingId, fetched);
			})
			.catch((error: unknown) => {
				// 取得先の URL は出さない（記録するのは録画 ID とエラーだけ）
				logger.warn(
					{ err: error, recordingId, errorCode: 'METADATA_FETCH_FAILED' },
					'動画のタイトルの取得に失敗しました',
				);
			})
			.finally(() => {
				// 後から始めた取得のエントリは消さない
				if (metadataFetches.get(recordingId) === fetching) metadataFetches.delete(recordingId);
			});
		metadataFetches.set(recordingId, fetching);
	}

	/** 取得したメタデータを、タイトルが null の行に限って記録し、画面に取り直させる */
	function saveMetadata(recordingId: string, fetched: VideoMetadata | null): void {
		const current = load(recordingId);
		const patch = current ? recordingMetadataPatch(current, fetched) : null;
		if (!patch) {
			if (!fetched) {
				logger.info({ recordingId }, '動画のタイトルを取得できませんでした。動画 ID で命名します');
			}
			return;
		}
		const result = db
			.update(recordings)
			.set({ ...patch, updatedAt: now() })
			.where(and(eq(recordings.id, recordingId), isNull(recordings.title)))
			.run();
		if (result.changes !== 1) return;
		const updated = load(recordingId);
		if (updated) {
			publish({ type: 'recording.updated', data: { recordingId, status: updated.status } });
		}
	}

	/**
	 * ファイルを保存先へ移す前に、タイトルの取得を待つ（§8.3）。
	 * 進捗行を出さずに終わったなど、まだ一度も取得していなければここで始める。
	 * 上限時間を過ぎるか、終了処理で中断されたら待つのをやめる
	 */
	async function waitForMetadata(recordingId: string, videoId: string): Promise<void> {
		if (!metadataFetches.has(recordingId) && !metadataRequested.has(recordingId)) {
			fetchMetadata(recordingId, videoId);
		}
		const fetching = metadataFetches.get(recordingId);
		if (!fetching) return;
		const settled = await settleWithin(fetching, metadataWaitMs, postProcessAbort.signal);
		if (settled) return;
		if (postProcessAbort.signal.aborted) {
			logger.warn(
				{ recordingId, errorCode: 'METADATA_WAIT_ABORTED' },
				'サーバーの終了処理のため、動画のタイトルの取得を待たずに動画 ID で命名します',
			);
		} else {
			logger.warn(
				{ recordingId, errorCode: 'METADATA_WAIT_TIMEOUT' },
				'動画のタイトルの取得が終わらないため、動画 ID で命名します',
			);
		}
	}

	/**
	 * 終了した録画のファイルを temporary/ から移す（§8.2、§8.3）。
	 * 完了した録画の最後の試行の動画は recordings/、それ以外（部分ファイル、失敗した試行の動画）は partial/ へ置く。
	 * yt-dlp の断片ファイル（.part-FragN、形式別の .fNNN）は、並び順や形式が分かるよう
	 * 元の名前のまま partial/<録画ジョブID>/attempt-N/ に置く。
	 * 配置先を DB に記録してから一時ファイル側を外すので、途中で落ちても DB は実在するファイルを指す。
	 * 移せなかったファイルは temporary/ に残し、削除しない（§7.6）。
	 */
	function placeFiles(
		recordingId: string,
		options: { completed: boolean; finalAttemptId?: string },
	): void {
		const job = load(recordingId);
		if (!job) return;
		const temporaryRoot = path.join(storageRoot, 'temporary');
		const temporaryPrefix = `${path.join(temporaryRoot, job.id)}${path.sep}`;
		const files = db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.recordingId, job.id))
			.orderBy(asc(recordingFiles.createdAt))
			.all()
			.filter((file) => file.filePath.startsWith(temporaryPrefix));
		const placedDirectories = new Set<string>();
		for (const file of files) {
			try {
				const name = path.basename(file.filePath);
				const isFinalVideo =
					options.completed &&
					file.fileType === 'video' &&
					file.attemptId === options.finalAttemptId;
				const placed = PLAIN_OUTPUT_NAME.test(name)
					? placeIntoStorage({
							root: storageRoot,
							sourcePath: file.filePath,
							destination: isFinalVideo ? 'recordings' : 'partial',
							fileName: buildRecordingFileName({
								title: job.title,
								videoId: job.videoId,
								startedAt: job.startedAt ?? job.requestedAt,
								extension: outputExtension(name),
							}),
						})
					: placeIntoStorage({
							root: storageRoot,
							sourcePath: file.filePath,
							destination: 'partial',
							fileName: name,
							subdirectory: path.relative(temporaryRoot, path.dirname(file.filePath)),
						});
				db.update(recordingFiles)
					.set({ filePath: placed.target, updatedAt: now() })
					.where(eq(recordingFiles.id, file.id))
					.run();
				placedDirectories.add(isFinalVideo ? 'recordings' : 'partial');
				try {
					placed.releaseSource();
				} catch (error) {
					logger.warn(
						{
							err: error,
							recordingId: job.id,
							fileId: file.id,
							errorCode: 'FILE_SOURCE_RELEASE_FAILED',
						},
						'一時ファイルを外せませんでした。保存先には配置済みです',
					);
				}
			} catch (error) {
				logger.error(
					{ err: error, recordingId: job.id, fileId: file.id, errorCode: 'FILE_PLACEMENT_FAILED' },
					'録画ファイルを保存先へ移せませんでした',
				);
			}
		}
		// 録画の保存先は、完成ファイルがあれば recordings/、無ければ partial/ とする
		const outputDirectory = placedDirectories.has('recordings')
			? 'recordings'
			: placedDirectories.has('partial')
				? 'partial'
				: undefined;
		if (outputDirectory) {
			db.update(recordings)
				.set({ outputDirectory: path.join(storageRoot, outputDirectory), updatedAt: now() })
				.where(eq(recordings.id, job.id))
				.run();
		}
	}

	/**
	 * 各試行のディレクトリに、yt-dlp が結合しなかった形式別のファイルが残っていれば結合し、登録する（§7.7）。
	 * 結合の元にしたファイルは削除せず、部分ファイルとして登録して partial/ に残す。
	 * 結合して動画ができた試行の ID を返す。終了処理が始まっていれば結合しない（元のファイルは残る）
	 */
	async function mergeLeftoverFormats(recordingId: string, videoId: string): Promise<Set<string>> {
		const merged = new Set<string>();
		if (!postProcessor) return merged;
		const attempts = db
			.select()
			.from(recordingAttempts)
			.where(eq(recordingAttempts.recordingId, recordingId))
			.all();
		for (const attempt of attempts) {
			if (postProcessAbort.signal.aborted) break;
			const directory = temporaryAttemptDirectory(storageRoot, recordingId, attempt.attemptNumber);
			try {
				const result = await postProcessor.mergeLeftoverFormats(
					directory,
					videoId,
					postProcessAbort.signal,
				);
				if (result.status === 'not_needed') continue;
				if (result.status === 'merged') {
					merged.add(attempt.id);
					logger.info({ recordingId }, '形式別のファイルを結合しました');
				} else {
					logger.warn(
						{ recordingId, errorCode: 'MERGE_SKIPPED', reason: result.reason },
						'形式別のファイルを結合しませんでした',
					);
				}
				registerFiles(recordingId, attempt.id, directory, result.sourcePaths);
			} catch (error) {
				logger.error(
					{ err: error, recordingId, errorCode: 'MERGE_FAILED' },
					'形式別のファイルの結合に失敗しました',
				);
			}
		}
		return merged;
	}

	/**
	 * 録画の動画ファイルを FFprobe で検証し、コーデックと長さを記録する（§7.7）。
	 * 検証に失敗しても録画の状態は変えず、ファイルも削除しない。verification_status だけを failed にする
	 */
	/**
	 * これまでの試行が、結合済みで使える動画を残しているか（§10.4）。
	 * 検証は録画の確定時にまとめて行うため、再試行の時点では検証の結果を問わない
	 */
	function hasVideoFromEarlierAttempt(recordingId: string): boolean {
		return (
			db
				.select({ id: recordingFiles.id })
				.from(recordingFiles)
				.where(
					and(
						eq(recordingFiles.recordingId, recordingId),
						eq(recordingFiles.fileType, 'video'),
						eq(recordingFiles.availabilityStatus, 'available'),
					),
				)
				.get() !== undefined
		);
	}

	/** 最後の試行より前の試行が残した、検証済みで使える動画があるか（§10.4） */
	function hasVerifiedVideoFromEarlierAttempt(
		recordingId: string,
		finalAttemptId: string,
	): boolean {
		return db
			.select({ attemptId: recordingFiles.attemptId })
			.from(recordingFiles)
			.where(
				and(
					eq(recordingFiles.recordingId, recordingId),
					eq(recordingFiles.fileType, 'video'),
					eq(recordingFiles.verificationStatus, 'verified'),
					eq(recordingFiles.availabilityStatus, 'available'),
				),
			)
			.all()
			.some((file) => file.attemptId !== null && file.attemptId !== finalAttemptId);
	}

	async function verifyFiles(recordingId: string): Promise<void> {
		if (!postProcessor) return;
		const targets = db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.recordingId, recordingId))
			.all()
			.filter((file) => file.fileType === 'video' && file.verificationStatus === 'unverified');
		for (const file of targets) {
			try {
				const result = await postProcessor.probe(file.filePath, postProcessAbort.signal);
				// 終了処理で中断した検証は失敗にせず、unverified のまま残す
				if (postProcessAbort.signal.aborted) return;
				db.update(recordingFiles)
					.set(
						result.ok
							? {
									verificationStatus: 'verified',
									videoCodec: result.videoCodec,
									audioCodec: result.audioCodec,
									durationSeconds: result.durationSeconds,
									updatedAt: now(),
								}
							: { verificationStatus: 'failed', updatedAt: now() },
					)
					.where(eq(recordingFiles.id, file.id))
					.run();
				if (!result.ok) {
					logger.warn(
						{
							recordingId,
							fileId: file.id,
							errorCode: 'VERIFICATION_FAILED',
							reason: result.reason,
						},
						'録画ファイルの検証に失敗しました。ファイルは残します',
					);
				}
			} catch (error) {
				logger.error(
					{ err: error, recordingId, fileId: file.id, errorCode: 'VERIFICATION_ERROR' },
					'録画ファイルを検証できませんでした',
				);
			}
		}
	}

	/** 出力ディレクトリのファイルを登録する。部分ファイル（.part）も削除せず記録する（§7.6） */
	function registerFiles(
		recordingId: string,
		attemptId: string,
		directory: string,
		/** 結合の元にした形式別のファイル。部分ファイルとして登録する */
		mergeSources: readonly string[] = [],
	) {
		const registered: { fileType: string }[] = [];
		for (const name of readdirSync(directory)) {
			const filePath = path.join(directory, name);
			const stat = statSync(filePath);
			if (!stat.isFile() || stat.size === 0) continue;
			const fileType = mergeSources.includes(filePath) ? 'partial' : classifyOutputFile(name);
			// yt-dlp の中間ファイル（結合前の .fNNN、.ytdl など）は登録しない。削除もしない（§7.6）
			if (!fileType) continue;
			db.insert(recordingFiles)
				.values({
					id: newId(),
					recordingId,
					attemptId,
					filePath,
					fileType,
					containerFormat: path.extname(name).slice(1) || null,
					fileSize: stat.size,
					verificationStatus: 'unverified',
					availabilityStatus: 'available',
					createdAt: now(),
					updatedAt: now(),
				})
				.onConflictDoNothing()
				.run();
			registered.push({ fileType });
		}
		return registered;
	}

	/** 前回の起動で実行中だったジョブ（queued 以外の未終了） */
	const RECOVERABLE_STATUSES = [
		'waiting',
		'starting',
		'recording',
		'retrying',
		'stopping',
		'processing',
	] as const satisfies readonly RecordingStatus[];

	const signalProcessGroup =
		options.signalProcessGroup ??
		((processGroupId: number, signal: 'SIGINT' | 'SIGKILL') => {
			process.kill(-processGroupId, signal);
		});
	const isProcessGroupAlive =
		options.isProcessGroupAlive ??
		((processGroupId: number) => {
			try {
				process.kill(-processGroupId, 0);
				return true;
			} catch (error) {
				// EPERM は存在するが権限が無い。存在するものとして扱う
				return (error as NodeJS.ErrnoException).code !== 'ESRCH';
			}
		});
	const recoveryPollIntervalMs = options.recoveryPollIntervalMs ?? 500;
	const orphanKillWaitMs = options.orphanKillWaitMs ?? 5_000;
	/** 実行中の復旧。shutdown はこれを待ってから終える */
	let recoveryPromise: Promise<void> | undefined;

	/**
	 * 前回の録画プロセス（グループ）の状態。
	 * - alive: リーダーが開始時刻の一致するまま動いている
	 * - group_only: リーダーは終わったが、同じグループのプロセス（ffmpeg など）が残っている。
	 *   グループが残っている間、その ID は別のプロセスに再利用されない
	 * - gone: グループごと終わった（PID が別のプロセスに再利用されている場合も含む）
	 * - unknown: ps が失敗して確かめられない
	 */
	async function orphanState(
		pid: number,
		processStartedAt: Date,
	): Promise<'alive' | 'group_only' | 'gone' | 'unknown'> {
		const inspection = await processInspector.inspect(pid);
		if (inspection.state === 'error') return 'unknown';
		if (inspection.state === 'running') {
			return isSameProcess(processStartedAt, inspection.startedAt) ? 'alive' : 'gone';
		}
		return isProcessGroupAlive(pid) ? 'group_only' : 'gone';
	}

	/**
	 * 前回の録画プロセスのグループへ SIGINT を送り、猶予時間内に終わらなければ SIGKILL を送る（FR-007）。
	 * シグナルの前には毎回、開始時刻を照合する（§7.2）。グループごと終わったことを確かめられれば true
	 */
	async function terminateOrphan(
		recordingId: string,
		pid: number,
		processStartedAt: Date,
	): Promise<boolean> {
		const jobLogger = logger.child({ recordingId, pid });
		for (const [signal, waitMs] of [
			['SIGINT', gracefulStopTimeoutMs],
			['SIGKILL', orphanKillWaitMs],
		] as const) {
			const state = await orphanState(pid, processStartedAt);
			if (state === 'gone') return true;
			if (state === 'unknown') return false;
			try {
				signalProcessGroup(pid, signal);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
				throw error;
			}
			jobLogger.warn({ signal }, '前回の起動で残った録画プロセスを止めます');
			const deadline = Date.now() + waitMs;
			for (;;) {
				await new Promise((resolve) => setTimeout(resolve, recoveryPollIntervalMs));
				const current = await orphanState(pid, processStartedAt);
				if (current === 'gone') return true;
				if (Date.now() >= deadline) {
					if (current === 'unknown') return false;
					break;
				}
			}
		}
		return false;
	}

	/** 前回の試行のファイルを登録し、partial/ などへ移す（削除しない、§7.6） */
	function salvageFiles(recordingId: string, attempt: { id: string; attemptNumber: number }) {
		const directory = temporaryAttemptDirectory(storageRoot, recordingId, attempt.attemptNumber);
		if (existsSync(directory)) registerFiles(recordingId, attempt.id, directory);
		placeFiles(recordingId, { completed: false });
	}

	/**
	 * ジョブを interrupted として確定させる。前回の録画プロセスが止まったと確かめられない場合は
	 * errorCode を ORPHAN_UNVERIFIED にする（再実行 API は二重に起動しないよう拒否する）
	 */
	function interruptRecovered(
		job: RecordingRow,
		details: { action: string; filesMoved: boolean; orphanUnverified: boolean },
	): void {
		const current = load(job.id);
		if (!current || !canTransition(current.status, 'interrupted')) return;
		const stopReason = current.stopReason ?? 'host_shutdown';
		const changed = transition(job.id, 'interrupted', {
			stopReason,
			errorCode: details.orphanUnverified ? ORPHAN_UNVERIFIED : 'INTERRUPTED_BY_RESTART',
			errorMessage: details.orphanUnverified
				? 'サーバーの再起動で録画が中断されました。前回の録画プロセスが止まったことを確かめられていません'
				: 'サーバーの再起動で録画が中断されました',
			finishedAt: now(),
		});
		if (!changed) return;
		// 再試行待ちだったジョブの直前の障害など、上書きする前のエラーを残す
		recordEvent(
			job.id,
			'recording.recovered',
			{
				from: current.status,
				to: 'interrupted',
				previousErrorCode: current.errorCode,
				...details,
			},
			'warning',
		);
		recordEvent(job.id, 'recording.finished', { status: 'interrupted', stopReason });
		logger.warn(
			{ recordingId: job.id, from: current.status, action: details.action },
			'前回の起動で実行中だった録画を中断として記録しました',
		);
	}

	async function recoverJob(job: RecordingRow): Promise<void> {
		const jobLogger = logger.child({ recordingId: job.id });
		const attempt = db
			.select()
			.from(recordingAttempts)
			.where(eq(recordingAttempts.recordingId, job.id))
			.orderBy(desc(recordingAttempts.attemptNumber))
			.limit(1)
			.get();
		// 終了を記録していない試行は、PID が記録されていれば照合する。
		// 試行はジョブを確定させた後に終了を記録するため、復旧の途中で落ちても次の起動で照合し直せる
		const recorded = attempt?.finishedAt === null ? attempt : undefined;
		const inspection =
			recorded && needsInspection(recorded)
				? await processInspector.inspect(recorded.processId)
				: undefined;
		let decision = decideRecovery(recorded, inspection);
		// プロセスグループ ID は PID と同じ値で記録している。違う・不正な値ならシグナルを送らない
		if (
			decision.action === 'terminate' &&
			!(recorded?.processGroupId === decision.pid && decision.pid > 1)
		) {
			decision = { action: 'interrupt_without_files', reason: 'start_time_unknown' };
		}
		let moveFiles = decision.action !== 'interrupt_without_files';
		let orphanUnverified = decision.action === 'interrupt_without_files';
		if (decision.action === 'terminate' && recorded?.processStartedAt) {
			const stopped = await terminateOrphan(job.id, decision.pid, recorded.processStartedAt);
			// 止まったことを確かめられなければ、書き込み中かもしれないファイルを動かさない
			if (!stopped) {
				moveFiles = false;
				orphanUnverified = true;
				jobLogger.error(
					{ pid: decision.pid, errorCode: 'ORPHAN_PROCESS_NOT_STOPPED' },
					'前回の録画プロセスの終了を確かめられませんでした',
				);
			}
		}
		if (decision.action === 'interrupt' && decision.reason === 'process_mismatch') {
			jobLogger.error(
				{ pid: recorded?.processId, errorCode: 'PROCESS_MISMATCH' },
				'プロセス開始時刻が一致しないため、シグナルを送りません',
			);
		}
		if (decision.action === 'interrupt_without_files') {
			jobLogger.warn(
				{ pid: recorded?.processId, reason: decision.reason },
				'前回の録画プロセスを照合できないため、ファイルを一時ディレクトリに残します',
			);
		}

		if (moveFiles && attempt) salvageFiles(job.id, attempt);
		interruptRecovered(job, { action: decision.action, filesMoved: moveFiles, orphanUnverified });
		// 試行はジョブを確定させた後に更新する（途中で落ちても、次の起動で同じ試行を照合し直せる）
		if (attempt && attempt.finishedAt === null) {
			db.update(recordingAttempts)
				.set({ status: 'interrupted', finishedAt: now() })
				.where(eq(recordingAttempts.id, attempt.id))
				.run();
		}
	}

	async function recover(): Promise<void> {
		const jobs = db
			.select()
			.from(recordings)
			.where(inArray(recordings.status, [...RECOVERABLE_STATUSES]))
			.all()
			// この起動で動かしているジョブは対象にしない
			.filter((job) => !running.has(job.id) && !activeJobIds().has(job.id));
		// 1 件の失敗で残りの復旧を止めない
		await Promise.all(
			jobs.map((job) =>
				recoverJob(job).catch((error) => {
					logger.error(
						{ err: error, recordingId: job.id, errorCode: 'RECOVERY_FAILED' },
						'録画ジョブの復旧に失敗しました',
					);
					// 前回の録画プロセスが生きているかもしれないため、ファイルは動かさない
					try {
						interruptRecovered(job, {
							action: 'failed',
							filesMoved: false,
							orphanUnverified: true,
						});
					} catch (markError) {
						logger.error(
							{ err: markError, recordingId: job.id, errorCode: 'RECOVERY_FAILED' },
							'復旧できなかった録画ジョブを記録できませんでした',
						);
					}
				}),
			),
		);
	}

	/** 復旧を 1 回だけ行う。復旧の間は新しいジョブを取得しない（tick の recovering） */
	function runRecovery(): Promise<void> {
		if (!recoveryPromise) {
			recovering = true;
			recoveryPromise = recover()
				.catch((error) => {
					logger.error({ err: error, errorCode: 'RECOVERY_FAILED' }, '起動時の復旧に失敗しました');
				})
				.finally(() => {
					recovering = false;
				});
		}
		return recoveryPromise;
	}

	return {
		start() {
			if (pollTimer || recovering || shuttingDown) return;
			void runRecovery().then(() => {
				if (shuttingDown || pollTimer) return;
				pollTimer = setInterval(tick, pollIntervalMs);
				tick();
			});
		},
		recover: runRecovery,
		tick,
		requestStop: stopJob,
		activeRecordingIds: () => [...activeJobIds()],
		async shutdown() {
			shuttingDown = true;
			// 結合・検証の子プロセスを止める。中断したファイルは元のまま残し、検証は unverified のままにする
			postProcessAbort.abort();
			if (pollTimer) clearInterval(pollTimer);
			// 復旧の途中で終わらせない（試行とジョブの記録が食い違わないように）
			await recoveryPromise;
			// 再試行の待機中のジョブは起動せず、中断として確定させる（再起動時の復旧で扱う）
			const waitingRetries = [...retryTimers.keys(), ...pendingRetries];
			for (const timer of retryTimers.values()) clearTimeout(timer);
			retryTimers.clear();
			pendingRetries.length = 0;
			for (const id of waitingRetries) {
				try {
					const current = load(id);
					if (current && canTransition(current.status, 'interrupted')) {
						transition(id, 'interrupted', { stopReason: 'host_shutdown', finishedAt: now() });
					}
					placeFiles(id, { completed: false });
				} catch (error) {
					logger.error(
						{ err: error, recordingId: id, errorCode: 'SHUTDOWN_FAILED' },
						'再試行待ちのジョブを中断として記録できませんでした',
					);
				}
			}
			// SIGINT で止まらないプロセスは、猶予時間の後に SIGKILL で止める（FR-007、§29.4）
			await Promise.all([...processes.keys()].map((id) => signalStop(id)));
			// 照合できずにシグナルを送れなかったプロセスがあっても、終了処理が止まり続けないようにする
			let giveUp: NodeJS.Timeout | undefined;
			await Promise.race([
				Promise.allSettled([...running.values(), ...detachedFinalizations]),
				new Promise((resolve) => {
					giveUp = setTimeout(resolve, gracefulStopTimeoutMs * 2);
				}),
			]);
			clearTimeout(giveUp);
		},
	};
}

/** 録画で使うコンテナ形式（§7.7） */
const RECORDING_EXTENSIONS = new Set(['mp4', 'mkv', 'webm', 'm4a', 'mp3', 'opus']);

/**
 * 出力ディレクトリのファイルを分類する。録画結果として扱わないファイルは undefined を返す。
 * 有効性の検証（FFprobe）は終了後の processing で行う（verifyFiles）。
 */
function classifyOutputFile(name: string): 'video' | 'partial' | undefined {
	if (name.endsWith('.part') || /\.part-Frag\d+/.test(name)) return 'partial';
	// 結合前の形式別ファイル（例: video.f137.mp4）や一時ファイル（.temp.mp4）は結果ではない
	if (/\.f\d+(-[0-9a-z]+)?\.\w+$/.test(name) || /\.temp\.\w+$/.test(name)) return undefined;
	const extension = path.extname(name).slice(1).toLowerCase();
	return RECORDING_EXTENSIONS.has(extension) ? 'video' : undefined;
}

/** yt-dlp が出力テンプレート（%(id)s.%(ext)s）どおりに作るファイル名。断片や形式別のファイルは含まない */
const PLAIN_OUTPUT_NAME = /^[A-Za-z0-9_-]{11}\.[a-z0-9]{1,5}(\.part)?$/i;

/** 一時ファイル名から保存時の拡張子を取り出す（例: mp4、mp4.part） */
function outputExtension(filePath: string): string {
	const match = /\.([a-z0-9]{1,5}(\.part)?)$/i.exec(path.basename(filePath));
	return match?.[1]?.toLowerCase() ?? 'part';
}

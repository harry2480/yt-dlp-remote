import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { RecordingStatus, StopReason } from '@app/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { events, recordingAttempts, recordingFiles, recordings } from '../database/schema';
import { type AppLogger, categoryLogger } from '../logging/logger';
import { maskString } from '../logging/mask';
import type { RecordingEngine, RecordingExit, RecordingProcess } from '../recording/engine';
import { classifyExit, summarizeStderr } from '../recording/exit-classifier';
import { DEFAULT_RETRY_POLICY, decideRetry } from '../recording/retry-policy';
import { assertTransition, canTransition } from '../recording/status-transition';
import { resolveFinalStatus } from '../recording/stop-reason';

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
	/** 録画中の一時ファイルを置くディレクトリ（絶対パス）。ジョブごとにサブディレクトリを作る */
	workDirectory: string;
	/** DB を確認する間隔（scheduler_interval、既定 1 秒） */
	pollIntervalMs?: number;
	/** 同時に実行する録画の上限（max_concurrent_recordings、既定 3） */
	maxConcurrent?: number;
	retryPolicy?: RetryPolicyOptions;
	now?: () => Date;
	newId?: () => string;
};

export type RecordingWorker = {
	/** 定期的な取得を始める */
	start(): void;
	/** 待たずに 1 回取得する（録画要求の登録直後など） */
	tick(): void;
	/** 新しいジョブの取得をやめ、実行中の録画プロセスを止めて終了を待つ */
	shutdown(): Promise<void>;
};

export function createRecordingWorker(options: RecordingWorkerOptions): RecordingWorker {
	const { db, engine } = options;
	const logger = categoryLogger(options.logger, 'recording');
	const pollIntervalMs = options.pollIntervalMs ?? 1_000;
	const maxConcurrent = options.maxConcurrent ?? 3;
	const retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
	const now = options.now ?? (() => new Date());
	const newId = options.newId ?? randomUUID;

	const running = new Map<string, Promise<void>>();
	const processes = new Map<string, RecordingProcess>();
	const retryTimers = new Map<string, NodeJS.Timeout>();
	let pollTimer: NodeJS.Timeout | undefined;
	let shuttingDown = false;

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
		return db.transaction((tx) => {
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
	}

	/** 最も古い queued ジョブを 1 件取得し、起動準備の状態にする */
	function claimNext(): RecordingRow | undefined {
		return db.transaction((tx) => {
			const job = tx
				.select()
				.from(recordings)
				.where(eq(recordings.status, 'queued'))
				.orderBy(asc(recordings.requestedAt))
				.limit(1)
				.get();
			if (!job) return undefined;
			// 配信開始待ちは yt-dlp の待機機能を使うため、待機中も子プロセスとして起動する（§29.4）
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

	function tick(): void {
		if (shuttingDown) return;
		while (running.size < maxConcurrent) {
			let job: RecordingRow | undefined;
			try {
				job = claimNext();
			} catch (error) {
				logger.error({ err: error, errorCode: 'CLAIM_FAILED' }, '録画ジョブの取得に失敗しました');
				return;
			}
			if (!job) return;
			launch(job);
		}
	}

	function launch(job: RecordingRow): void {
		const promise = runAttempt(job)
			.catch((error) => {
				logger.error(
					{ err: error, recordingId: job.id, errorCode: 'WORKER_ERROR' },
					'録画処理で例外が発生しました',
				);
			})
			.finally(() => {
				running.delete(job.id);
				tick();
			});
		running.set(job.id, promise);
	}

	async function runAttempt(job: RecordingRow): Promise<void> {
		const attemptNumber = job.retryCount + 1;
		const jobLogger = logger.child({
			recordingId: job.id,
			scheduleId: job.scheduleId ?? undefined,
		});
		const outputDirectory = path.join(options.workDirectory, job.id, `attempt-${attemptNumber}`);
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
		let exit: RecordingExit;
		try {
			const process = engine.start({
				recordingId: job.id,
				videoId: job.videoId,
				quality: job.requestedQuality,
				liveFromStart: job.liveFromStart,
				outputTemplate: path.join(outputDirectory, '%(id)s.%(ext)s'),
				workingDirectory: outputDirectory,
			});
			processes.set(job.id, process);
			db.update(recordingAttempts)
				.set({ processId: process.pid, processGroupId: process.pid, processStartedAt: now() })
				.where(eq(recordingAttempts.id, attemptId))
				.run();
			jobLogger.info({ pid: process.pid, attemptNumber }, '録画プロセスを起動しました');

			process.onRecordingStarted(() => {
				recordingStarted = true;
				const current = load(job.id);
				if (current && canTransition(current.status, 'recording')) {
					transition(job.id, 'recording', { startedAt: current.startedAt ?? now() });
					jobLogger.info('録画を開始しました');
				}
			});
			exit = await process.exited;
		} catch (error) {
			exit = {
				exitCode: null,
				signal: null,
				stderrTail: error instanceof Error ? error.message : String(error),
			};
		} finally {
			processes.delete(job.id);
		}

		const stopReason = classifyExit(exit, { hostShutdown: shuttingDown });
		const errorMessage =
			stopReason === 'stream_ended' ? null : maskString(summarizeStderr(exit.stderrTail) ?? '');
		db.update(recordingAttempts)
			.set({
				finishedAt: now(),
				exitCode: exit.exitCode,
				exitSignal: exit.signal,
				status: stopReason === 'stream_ended' ? 'succeeded' : 'failed',
				errorMessage,
			})
			.where(eq(recordingAttempts.id, attemptId))
			.run();
		const files = registerFiles(job.id, attemptId, outputDirectory);
		jobLogger.info(
			{ exitCode: exit.exitCode, signal: exit.signal, stopReason },
			'録画プロセスが終了しました',
		);

		const latest = load(job.id);
		if (!latest) return;

		if (!shuttingDown) {
			const decision = decideRetry(
				{
					retryCount: latest.retryCount,
					stopReason,
					userRequestedStop: latest.stopRequestedAt !== null,
					deadlineAt: latest.endAt?.getTime(),
					now: now().getTime(),
				},
				retryPolicy,
			);
			if (decision.retry && canTransition(latest.status, 'retrying')) {
				scheduleRetry(latest, decision.delayMs, stopReason, errorMessage);
				return;
			}
		}

		finalize(latest, stopReason, {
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
			const latest = load(job.id);
			if (latest?.status !== 'retrying') return;
			// 再試行では待機の有無にかかわらず starting から起動し直す
			if (!transition(job.id, 'starting')) return;
			const restarted = load(job.id);
			if (restarted) launch(restarted);
		}, delayMs);
		retryTimers.set(job.id, timer);
	}

	function finalize(
		job: RecordingRow,
		stopReason: StopReason,
		result: { hasValidFile: boolean; recordingStarted: boolean; errorMessage: string | null },
	): void {
		const reason = job.stopReason ?? stopReason;
		const finalStatus = resolveFinalStatus({
			reason,
			hasValidFile: result.hasValidFile,
			recordingStarted: result.recordingStarted,
		});
		const patch: Partial<RecordingRow> = {
			stopReason: reason,
			finishedAt: now(),
			errorCode: finalStatus === 'completed' ? null : reason.toUpperCase(),
			errorMessage: finalStatus === 'completed' ? null : result.errorMessage,
		};
		// ファイルの検証（FFprobe）は processing で行う。現時点ではファイルの有無だけを確認する（#30 で拡張）
		if (!canTransition(job.status, finalStatus) && canTransition(job.status, 'processing')) {
			transition(job.id, 'processing');
		}
		const current = load(job.id);
		if (current && canTransition(current.status, finalStatus)) {
			transition(job.id, finalStatus, patch);
		} else if (current) {
			logger.error(
				{
					recordingId: job.id,
					from: current.status,
					to: finalStatus,
					errorCode: 'FINALIZE_FAILED',
				},
				'録画の最終状態を記録できませんでした',
			);
		}
		recordEvent(job.id, 'recording.finished', { status: finalStatus, stopReason: reason });
	}

	/** 出力ディレクトリのファイルを登録する。部分ファイル（.part）も削除せず記録する（§7.6） */
	function registerFiles(recordingId: string, attemptId: string, directory: string) {
		const registered: { fileType: string }[] = [];
		for (const name of readdirSync(directory)) {
			const filePath = path.join(directory, name);
			const stat = statSync(filePath);
			if (!stat.isFile() || stat.size === 0) continue;
			const fileType = name.endsWith('.part') || name.includes('.part-') ? 'partial' : 'video';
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

	return {
		start() {
			if (pollTimer || shuttingDown) return;
			pollTimer = setInterval(tick, pollIntervalMs);
			tick();
		},
		tick,
		async shutdown() {
			shuttingDown = true;
			if (pollTimer) clearInterval(pollTimer);
			for (const timer of retryTimers.values()) clearTimeout(timer);
			retryTimers.clear();
			for (const process of processes.values()) process.signal('SIGINT');
			await Promise.allSettled([...running.values()]);
		},
	};
}

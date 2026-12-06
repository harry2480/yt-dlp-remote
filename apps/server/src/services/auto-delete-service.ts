import type { ServerEvent } from '@app/shared';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { recordingFiles, recordings } from '../database/schema';
import { recordingStatusEvent } from '../events/recording-events';
import { autoDeleteCutoff, decideAutoDelete } from '../storage/auto-delete-policy';
import { autoDeleteRecordingFile, storageReachable } from './recording-history';
import { readSettings } from './settings-service';

/**
 * 録画ファイルの自動削除（要件定義 §8.5）。
 * 設定 auto_delete_recordings（既定 false）が有効なときだけ、終了日時から auto_delete_retention_days を過ぎた
 * 完了録画の動画ファイルを削除する。対象の判定は auto-delete-policy.ts、削除は recording-history.ts の
 * autoDeleteRecordingFile（削除前の検証、§15.7）で行う。録画の履歴（行）は残す。
 * 設定は実行のたびに DB から読む（無効にしたら、再起動を待たずに止める）。
 */

type Logger = {
	info: (object: object, message: string) => void;
	warn: (object: object, message: string) => void;
	error: (object: object, message: string) => void;
};

type AutoDeleteDeps = {
	db: AppDatabase;
	storageRoot: string;
	logger: Logger;
	now?: () => Date;
	newId?: () => string;
	/** 録画ワーカーが扱っている録画ジョブの ID。念のため、これらのファイルは消さない */
	activeRecordingIds?: () => Iterable<string>;
	/**
	 * 状態の変化を SSE へ流す（§14）。ファイルを削除した録画について、既存の recording.completed を
	 * もう一度送り、画面に一覧・詳細を取り直させる（新しいイベント種別は作らない）
	 */
	publish?: (event: ServerEvent) => void;
	/** 1 回の実行で削除するファイルの上限。省略時は MAX_DELETIONS_PER_RUN */
	maxDeletionsPerRun?: number;
	/**
	 * FILE_NOT_DELETABLE を警告したファイルの ID。同じファイルの警告は 1 回だけ出す（毎時出し続けない）。
	 * 定期実行ではプロセスの間ずっと同じものを渡す。省略すると、その実行の中だけで数える
	 */
	warnedNotDeletable?: Set<string>;
};

/**
 * 1 回の実行で削除するファイルの上限。削除は同期処理でイベントループを止めるため、
 * 一度に大量に消さず、残りは次の実行（1 時間後）に回す
 */
const MAX_DELETIONS_PER_RUN = 50;

type AutoDeleteRunResult =
	| { ran: false; reason: 'disabled' | 'storage_unreachable' }
	| {
			ran: true;
			deleted: number;
			missing: number;
			skipped: number;
			failed: number;
			/** 上限に達して、残りを次の実行に回した */
			limited: boolean;
	  };

/**
 * 使える動画ファイルが残っている録画か。drizzle は単一テーブルの select で列名からテーブル名を省くため、
 * 相関サブクエリでは列を明示的に修飾する（recording-history.ts の totalFileSize と同じ）
 */
const hasAvailableVideo = sql`exists (
	select 1 from ${recordingFiles} as "rf"
	where "rf"."recording_id" = "recordings"."id"
		and "rf"."file_type" = 'video'
		and "rf"."availability_status" = 'available'
)`;

/** 自動削除を 1 回実行する */
export function runAutoDelete(deps: AutoDeleteDeps): AutoDeleteRunResult {
	const now = (deps.now ?? (() => new Date()))();
	const settings = readSettings({ db: deps.db });
	if (!settings.auto_delete_recordings) return { ran: false, reason: 'disabled' };
	// 外付けの保存先がマウントされていない間は、ファイルが全部見つからないように見えるため何もしない
	if (!storageReachable(deps.storageRoot)) {
		deps.logger.warn(
			{ errorCode: 'AUTO_DELETE_STORAGE_UNREACHABLE' },
			'保存先が見つからないため、録画ファイルの自動削除を見送りました',
		);
		return { ran: false, reason: 'storage_unreachable' };
	}
	const retentionDays = settings.auto_delete_retention_days;
	const active = new Set(deps.activeRecordingIds?.() ?? []);
	const decide = (
		recording: Parameters<typeof decideAutoDelete>[0]['recording'],
		files: Parameters<typeof decideAutoDelete>[0]['files'],
	) => decideAutoDelete({ recording, files, storageRoot: deps.storageRoot, now, retentionDays });

	// 判定の前の絞り込み（使える動画ファイルが残っているもの）。最終的な判定は decideAutoDelete で行う
	const candidates = deps.db
		.select()
		.from(recordings)
		.where(
			and(
				eq(recordings.status, 'completed'),
				eq(recordings.protected, false),
				lte(recordings.finishedAt, autoDeleteCutoff(now, retentionDays)),
				hasAvailableVideo,
			),
		)
		.orderBy(asc(recordings.finishedAt), asc(recordings.id))
		.all();

	const maxDeletions = deps.maxDeletionsPerRun ?? MAX_DELETIONS_PER_RUN;
	const warned = deps.warnedNotDeletable ?? new Set<string>();
	const result = {
		ran: true as const,
		deleted: 0,
		missing: 0,
		skipped: 0,
		failed: 0,
		limited: false,
	};
	for (const recording of candidates) {
		if (result.deleted >= maxDeletions) {
			result.limited = true;
			break;
		}
		if (active.has(recording.id)) continue;
		const files = deps.db
			.select()
			.from(recordingFiles)
			.where(eq(recordingFiles.recordingId, recording.id))
			.all();
		const decision = decide(recording, files);
		if (!decision.eligible) continue;
		let changed = false;
		for (const fileId of decision.fileIds) {
			if (result.deleted >= maxDeletions) {
				result.limited = true;
				break;
			}
			try {
				const outcome = autoDeleteRecordingFile(
					{ db: deps.db, storageRoot: deps.storageRoot, now: () => now, newId: deps.newId },
					{ recordingId: recording.id, fileId },
					// 削除の直前に、DB の最新の値で判定し直す
					(current, currentFiles) => {
						if (active.has(current.id)) return false;
						const again = decide(current, currentFiles);
						return again.eligible && again.fileIds.includes(fileId);
					},
					{ retentionDays },
				);
				if (outcome === 'deleted' || outcome === 'missing') changed = true;
				if (outcome === 'deleted') {
					result.deleted += 1;
					deps.logger.info(
						{ recordingId: recording.id, fileId, retentionDays },
						'保持期間を過ぎた録画ファイルを自動削除しました',
					);
				} else if (outcome === 'missing') {
					result.missing += 1;
					deps.logger.warn(
						{ recordingId: recording.id, fileId, errorCode: 'FILE_MISSING' },
						'自動削除しようとしたファイルが見つかりませんでした。missing にします',
					);
				} else {
					result.skipped += 1;
					if (outcome === 'not_deletable' && !warned.has(fileId)) {
						warned.add(fileId);
						deps.logger.warn(
							{ recordingId: recording.id, fileId, errorCode: 'FILE_NOT_DELETABLE' },
							'削除できる場所にない、または差し替えられたファイルのため、自動削除しませんでした',
						);
					}
				}
			} catch (error) {
				result.failed += 1;
				deps.logger.error(
					{ err: error, recordingId: recording.id, fileId, errorCode: 'AUTO_DELETE_FAILED' },
					'録画ファイルを自動削除できませんでした',
				);
			}
		}
		if (changed) {
			const event = recordingStatusEvent(recording.id, recording.status);
			if (event) deps.publish?.(event);
		}
	}
	return result;
}

/**
 * 自動削除の定期実行。起動時と、既定で 1 時間ごとに実行する（DB の定期バックアップの確認と同じ間隔）。
 * 削除は同期処理のため、実行が重なることはない
 */
export function createAutoDeleteScheduler(deps: AutoDeleteDeps & { intervalMs?: number }) {
	const intervalMs = deps.intervalMs ?? 60 * 60 * 1_000;
	let timer: NodeJS.Timeout | undefined;
	// 削除できないファイルの警告は、プロセスの間で 1 回だけ出す
	const warnedNotDeletable = deps.warnedNotDeletable ?? new Set<string>();

	function check(): AutoDeleteRunResult | undefined {
		try {
			return runAutoDelete({ ...deps, warnedNotDeletable });
		} catch (error) {
			deps.logger.error(
				{ err: error, errorCode: 'AUTO_DELETE_FAILED' },
				'録画ファイルの自動削除を実行できませんでした',
			);
			return undefined;
		}
	}

	return {
		start() {
			check();
			timer = setInterval(check, intervalMs);
			timer.unref?.();
		},
		stop() {
			if (timer) clearInterval(timer);
			timer = undefined;
		},
		check,
	};
}

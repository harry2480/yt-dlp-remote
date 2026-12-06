import path from 'node:path';
import type { RecordingStatus } from '@app/shared';

/**
 * 録画ファイルの自動削除の対象の判定（要件定義 §8.5、§15.7）。ファイルシステムや DB に触れない純粋な判定。
 * 削除するのは、保持日数を過ぎた完了（completed）の録画の、保存先ルートの recordings/ にある完成した動画だけ。
 *
 * - 部分録画（partial）・中断（interrupted）・録画中・後処理中など、completed 以外の録画は削除しない
 * - 保護（protected）を付けた録画は削除しない
 * - 検証に失敗したファイル（verification_status が failed）を 1 つでも持つ録画は、どのファイルも削除しない
 * - 完了した録画でも、部分ファイル（file_type が partial、partial/ に置いたもの）と temporary/ に残ったものは削除しない
 * - 空き容量は判定に使わない
 */

const DAY_MS = 24 * 60 * 60 * 1_000;

type PolicyRecording = {
	status: RecordingStatus;
	protected: boolean;
	finishedAt: Date | null;
};

type PolicyFile = {
	id: string;
	filePath: string;
	fileType: string;
	verificationStatus: string;
	availabilityStatus: string;
};

/** 削除しない理由 */
type AutoDeleteSkipReason =
	| 'not_completed'
	| 'protected'
	| 'not_finished'
	| 'retention_not_passed'
	| 'verification_failed'
	| 'no_deletable_files';

type AutoDeleteDecision =
	| { eligible: true; fileIds: string[] }
	| { eligible: false; reason: AutoDeleteSkipReason };

/** この日時以前に終わった録画が、保持期間を過ぎている */
export function autoDeleteCutoff(now: Date, retentionDays: number): Date {
	return new Date(now.getTime() - retentionDays * DAY_MS);
}

/** 保存先ルートの recordings/ の中を指すパスか（文字列の上での判定。実体の検証は削除の直前に行う） */
function isUnderRecordingsDirectory(storageRoot: string, filePath: string): boolean {
	const relative = path.relative(path.join(storageRoot, 'recordings'), filePath);
	return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** 録画とそのファイルについて、自動削除するファイルを決める */
export function decideAutoDelete(input: {
	recording: PolicyRecording;
	files: readonly PolicyFile[];
	storageRoot: string;
	now: Date;
	retentionDays: number;
}): AutoDeleteDecision {
	const { recording, files } = input;
	if (recording.status !== 'completed') return { eligible: false, reason: 'not_completed' };
	if (recording.protected) return { eligible: false, reason: 'protected' };
	if (!recording.finishedAt) return { eligible: false, reason: 'not_finished' };
	if (recording.finishedAt.getTime() > autoDeleteCutoff(input.now, input.retentionDays).getTime()) {
		return { eligible: false, reason: 'retention_not_passed' };
	}
	const remaining = files.filter((file) => file.availabilityStatus !== 'deleted');
	if (remaining.some((file) => file.verificationStatus === 'failed')) {
		return { eligible: false, reason: 'verification_failed' };
	}
	const fileIds = remaining
		.filter(
			(file) =>
				file.availabilityStatus === 'available' &&
				file.fileType === 'video' &&
				isUnderRecordingsDirectory(input.storageRoot, file.filePath),
		)
		.map((file) => file.id);
	if (fileIds.length === 0) return { eligible: false, reason: 'no_deletable_files' };
	return { eligible: true, fileIds };
}

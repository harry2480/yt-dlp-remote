import type { RecordingDetailResponse, RecordingFileResponse } from '@app/shared';

/**
 * 前の試行が partial/ に残した動画のうち、最後の試行の録画と内容が重なるもの（要件定義 §7.6）。
 * `--live-from-start` の録画は再試行で配信の最初から取り直すため、完了した録画では前の試行の動画が
 * 後の録画に含まれる。自動では削除せず、画面で知らせて利用者に選んでもらう。
 * 重なるとみなすのは、どちらも検証済みで、最後の試行の動画の長さが前の試行の動画以上のときに限る。
 * 重なる場合は、内容を含んでいる最後の試行の動画を返す
 */
export function coveringFinalFile(
	recording: Pick<RecordingDetailResponse, 'status' | 'liveFromStart' | 'files'>,
	file: RecordingFileResponse,
): RecordingFileResponse | null {
	if (recording.status !== 'completed' || !recording.liveFromStart) return null;
	if (!isVerifiedVideo(file) || file.directory !== 'partial' || file.durationSeconds === null) {
		return null;
	}
	const fileDuration = file.durationSeconds;
	return (
		recording.files.find(
			(candidate) =>
				candidate.id !== file.id &&
				candidate.attemptId !== file.attemptId &&
				candidate.directory === 'recordings' &&
				isVerifiedVideo(candidate) &&
				candidate.durationSeconds !== null &&
				candidate.durationSeconds >= fileDuration,
		) ?? null
	);
}

function isVerifiedVideo(file: RecordingFileResponse): boolean {
	return (
		file.fileType === 'video' &&
		file.availabilityStatus === 'available' &&
		file.verificationStatus === 'verified'
	);
}

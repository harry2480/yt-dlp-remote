import { API_BASE_PATH, type RecordingFileResponse } from '@app/shared';
import { useState } from 'react';

/**
 * 録画済み動画の再生とダウンロード（要件定義 FR-012、FR-013）。サーバーはファイルをそのまま配信し（Range 対応でシークできる）、
 * トランスコードはしない。ブラウザで再生できない形式は、ダウンロードか Mac 上での再生を案内する
 */

/** 再生・ダウンロードの対象になる置き場所。録画中の一時ファイル（temporary/）は対象外 */
const SERVABLE_DIRECTORIES = new Set(['recordings', 'partial']);

/** 再生・ダウンロードの対象になるか（サーバーの判定と同じ条件） */
export function isServableFile(file: RecordingFileResponse, recordingActive: boolean): boolean {
	return (
		!recordingActive &&
		file.fileType === 'video' &&
		file.availabilityStatus === 'available' &&
		file.directory !== null &&
		SERVABLE_DIRECTORIES.has(file.directory)
	);
}

export function fileUrl(recordingId: string, fileId: string, kind: 'video' | 'download'): string {
	return `${API_BASE_PATH}/recordings/${encodeURIComponent(recordingId)}/files/${encodeURIComponent(fileId)}/${kind}`;
}

/** ダウンロードのリンク。完成した動画をファイル ID 経由で取る（FR-013） */
function DownloadLink({ recordingId, file }: { recordingId: string; file: RecordingFileResponse }) {
	return (
		<a
			href={fileUrl(recordingId, file.id, 'download')}
			download={file.fileName}
			className="inline-block rounded-md border px-3 py-1.5 text-xs"
		>
			ダウンロード
		</a>
	);
}

export function FilePlayback({
	recordingId,
	file,
	recordingActive,
}: {
	recordingId: string;
	file: RecordingFileResponse;
	recordingActive: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [failed, setFailed] = useState(false);
	if (!isServableFile(file, recordingActive)) return null;
	if (!file.playable) {
		return (
			<div className="space-y-1">
				<p className="text-muted-foreground text-xs">
					この形式（{file.containerFormat ?? '不明'}
					）はブラウザで再生できません。ダウンロードするか、Mac 上で再生してください。
				</p>
				<DownloadLink recordingId={recordingId} file={file} />
			</div>
		);
	}
	return (
		<div className="space-y-1">
			{open && (
				<>
					{/* biome-ignore lint/a11y/useMediaCaption: 録画した配信には字幕のデータが無い */}
					<video
						controls
						playsInline
						preload="metadata"
						src={fileUrl(recordingId, file.id, 'video')}
						onError={() => setFailed(true)}
						className="w-full rounded-md bg-black"
					/>
				</>
			)}
			{failed && (
				<p role="alert" className="text-destructive text-xs">
					再生できませんでした。この端末のブラウザが対応していないコーデックの可能性があります。ダウンロードするか、Mac
					上で再生してください。
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				{!open && (
					<button
						type="button"
						onClick={() => setOpen(true)}
						className="rounded-md border px-3 py-1.5 text-xs"
					>
						再生
					</button>
				)}
				<DownloadLink recordingId={recordingId} file={file} />
			</div>
		</div>
	);
}

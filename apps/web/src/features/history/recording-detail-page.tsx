import {
	ACTIVE_RECORDING_STATUSES,
	type RecordingDetailResponse,
	type RecordingFileResponse,
	type RecordingLogsResponse,
} from '@app/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Lock } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { PageHeader } from '@/components/layout/page-header';
import { RECORDINGS_KEY } from '@/features/events/event-effects';
import { QUALITY_LABELS } from '@/features/new-recording/recording-options-fields';
import { ApiError, apiFetch, apiSend, UnreachableError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import {
	FILE_AVAILABILITY_LABELS,
	formatBytes,
	formatDuration,
	recordingDurationSeconds,
	STOP_REASON_LABELS,
} from '@/lib/labels';
import { cn } from '@/lib/utils';
import { FilePlayback } from './file-playback';
import { StatusBadge } from './history-page';
import { thumbnailFor } from './history-query';
import { canStopRecording, confirmStop } from './stop-recording';
import { coveringFinalFile } from './superseded-file';

const ACTIVE = new Set<string>(ACTIVE_RECORDING_STATUSES);
const RETRYABLE = new Set(['failed', 'interrupted']);

function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) return 'Macに接続できないため、操作できませんでした。';
	if (error instanceof ApiError) return error.message;
	return '操作できませんでした。';
}

function Item({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="grid grid-cols-[7rem_1fr] gap-2 py-1.5 text-sm">
			<dt className="text-muted-foreground">{label}</dt>
			<dd className="min-w-0 break-words">{children}</dd>
		</div>
	);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	const titleId = useId();
	return (
		<section aria-labelledby={titleId} className="mt-6">
			<h2 id={titleId} className="mb-2 font-bold text-base">
				{title}
			</h2>
			{children}
		</section>
	);
}

function endConditionText(recording: RecordingDetailResponse): string {
	const end = recording.endCondition;
	switch (end.type) {
		case 'stream_end':
			return '配信終了まで';
		case 'end_at':
			return `${formatDateTime(new Date(end.endAt))} まで`;
		case 'duration':
			return `${formatDuration(end.durationSeconds)}`;
		default:
			return '手動で停止';
	}
}

function FileRow({
	recording,
	file,
}: {
	recording: RecordingDetailResponse;
	file: RecordingFileResponse;
}) {
	const queryClient = useQueryClient();
	const remove = useMutation({
		mutationFn: () => apiSend('DELETE', `/recordings/${recording.id}/files/${file.id}`),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY }),
	});
	// サーバーが削除を受け付けるのは保存先の recordings/・partial/ のファイルだけ
	const deletable =
		file.availabilityStatus !== 'deleted' &&
		!ACTIVE.has(recording.status) &&
		(file.directory === 'recordings' || file.directory === 'partial');
	const missing = file.availabilityStatus === 'missing';
	const coveredBy = coveringFinalFile(recording, file);
	return (
		<li className="space-y-1 p-3 text-sm">
			<div className="flex items-start justify-between gap-2">
				<p className="min-w-0 break-all font-mono text-xs">{file.fileName}</p>
				<span
					className={cn(
						'shrink-0 rounded-pill px-2 py-0.5 text-xs',
						file.availabilityStatus === 'missing'
							? 'bg-destructive/10 text-destructive'
							: 'bg-muted',
					)}
				>
					{FILE_AVAILABILITY_LABELS[file.availabilityStatus] ?? file.availabilityStatus}
				</span>
			</div>
			<p className="text-muted-foreground text-xs">
				保存先：{file.directory ?? '保存先の外'}
				{file.fileSize !== null && ` ・ ${formatBytes(file.fileSize)}`}
				{file.containerFormat && ` ・ ${file.containerFormat}`}
			</p>
			<FilePlayback
				recordingId={recording.id}
				file={file}
				recordingActive={ACTIVE.has(recording.status)}
			/>
			{coveredBy && (
				<p className="text-muted-foreground text-xs">
					再試行で配信の最初から取り直したため、このファイルの内容は「{coveredBy.fileName}
					」に含まれています。不要なら削除できます（自動では削除しません）。
				</p>
			)}
			{file.availabilityStatus === 'missing' && (
				<p className="text-destructive text-xs">
					ファイルが見つかりません。Mac 上で移動・削除された可能性があります（履歴は残しています）。
				</p>
			)}
			{deletable && (
				<button
					type="button"
					disabled={remove.isPending}
					onClick={() => {
						if (
							window.confirm(
								`ファイル「${file.fileName}」を削除しますか？\n動画ファイルは元に戻せません。`,
							)
						) {
							remove.mutate();
						}
					}}
					className="rounded-md border border-destructive/40 px-3 py-1.5 text-destructive text-xs disabled:opacity-50"
				>
					{missing ? '記録を削除済みにする' : 'ファイルを削除'}
				</button>
			)}
			{remove.isError && (
				<p role="alert" className="text-destructive text-xs">
					{errorMessage(remove.error)}
				</p>
			)}
		</li>
	);
}

function Logs({ id }: { id: string }) {
	const logs = useQuery({
		queryKey: [...RECORDINGS_KEY, id, 'logs'],
		queryFn: () => apiFetch<RecordingLogsResponse>(`/recordings/${id}/logs`),
	});
	if (logs.isPending) return <p className="text-muted-foreground text-sm">読み込み中…</p>;
	if (!logs.data) {
		return (
			<p role="alert" className="text-destructive text-sm">
				ログを取得できませんでした。
			</p>
		);
	}
	const { attempts, events } = logs.data;
	return (
		<div className="space-y-4">
			{attempts.length > 0 && (
				<ul className="divide-y rounded-card border bg-card text-xs">
					{attempts.map((attempt) => (
						<li key={attempt.id} className="p-3">
							<p className="font-medium">
								試行 {attempt.attemptNumber}：{attempt.status}
								{attempt.exitCode !== null && `（終了コード ${attempt.exitCode}）`}
								{attempt.exitSignal && `（シグナル ${attempt.exitSignal}）`}
							</p>
							<p className="text-muted-foreground">
								{attempt.startedAt ? formatDateTime(new Date(attempt.startedAt)) : '-'} 〜{' '}
								{attempt.finishedAt ? formatDateTime(new Date(attempt.finishedAt)) : ''}
							</p>
							{attempt.errorMessage && <p className="text-destructive">{attempt.errorMessage}</p>}
						</li>
					))}
				</ul>
			)}
			{events.length === 0 ? (
				<p className="text-muted-foreground text-sm">記録されたイベントはありません。</p>
			) : (
				<ul className="max-h-96 divide-y overflow-y-auto rounded-card border bg-card font-mono text-xs">
					{events.map((event) => (
						<li key={event.id} className="p-2">
							<span className="text-muted-foreground">
								{formatDateTime(new Date(event.createdAt))}
							</span>{' '}
							<span className={cn(event.severity === 'error' && 'text-destructive')}>
								{event.eventType}
							</span>
							{event.payload !== null && event.payload !== undefined && (
								<span className="block break-all text-muted-foreground">
									{JSON.stringify(event.payload)}
								</span>
							)}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

/** 録画詳細画面（要件定義 §12.6） */
export function RecordingDetailPage() {
	const { id = '' } = useParams();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const detail = useQuery({
		queryKey: [...RECORDINGS_KEY, id, 'detail'],
		queryFn: () => apiFetch<RecordingDetailResponse>(`/recordings/${encodeURIComponent(id)}`),
	});
	const action = useMutation({
		mutationFn: (kind: 'stop' | 'retry') => apiSend('POST', `/recordings/${id}/${kind}`),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY }),
	});
	const protection = useMutation({
		mutationFn: (value: boolean) => apiSend('PATCH', `/recordings/${id}`, { protected: value }),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY }),
	});
	const removeHistory = useMutation({
		mutationFn: () => apiSend('DELETE', `/recordings/${id}`),
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY });
			navigate('/history', { replace: true });
		},
	});

	const back = (
		<Link
			to="/history"
			className="mb-3 inline-flex items-center gap-1 text-muted-foreground text-sm"
		>
			<ArrowLeft aria-hidden className="size-4" />
			履歴へ戻る
		</Link>
	);
	if (detail.isPending) {
		return (
			<section>
				{back}
				<p className="text-muted-foreground text-sm">読み込み中…</p>
			</section>
		);
	}
	if (!detail.data) {
		const notFound = detail.error instanceof ApiError && detail.error.status === 404;
		return (
			<section>
				{back}
				<p role="alert" className="text-destructive text-sm">
					{notFound ? '録画が見つかりません。' : '録画を取得できませんでした。'}
				</p>
			</section>
		);
	}
	const recording = detail.data;
	const active = ACTIVE.has(recording.status);
	const duration = recordingDurationSeconds(recording);
	const remainingFiles = recording.files.filter((file) => file.availabilityStatus !== 'deleted');

	return (
		<section>
			{back}
			<PageHeader title="録画の詳細">
				<StatusBadge status={recording.status} />
			</PageHeader>

			<div className="flex gap-3">
				<img
					src={thumbnailFor(recording)}
					alt=""
					referrerPolicy="no-referrer"
					className="aspect-video w-36 shrink-0 rounded-md bg-muted object-cover"
				/>
				<div className="min-w-0">
					<p className="break-words font-medium">{recording.title ?? recording.videoId}</p>
					{recording.channelName && (
						<p className="text-muted-foreground text-sm">{recording.channelName}</p>
					)}
					<a
						href={recording.url}
						target="_blank"
						rel="noreferrer noopener"
						className="break-all text-primary text-xs underline"
					>
						{recording.url}
					</a>
				</div>
			</div>

			<div className="mt-4 flex flex-wrap gap-2">
				{canStopRecording(recording.status) && (
					<button
						type="button"
						disabled={action.isPending}
						onClick={() =>
							confirmStop(() => {
								removeHistory.reset();
								action.mutate('stop');
							})
						}
						className="rounded-md border border-destructive/40 px-3 py-2 text-destructive text-sm disabled:opacity-50"
					>
						録画を停止
					</button>
				)}
				{RETRYABLE.has(recording.status) && (
					<button
						type="button"
						disabled={action.isPending}
						onClick={() => {
							removeHistory.reset();
							action.mutate('retry');
						}}
						className="rounded-md border px-3 py-2 text-sm disabled:opacity-50"
					>
						再試行
					</button>
				)}
				<button
					type="button"
					disabled={protection.isPending}
					aria-pressed={recording.protected}
					onClick={() => protection.mutate(!recording.protected)}
					className="inline-flex items-center gap-1 rounded-md border px-3 py-2 text-sm disabled:opacity-50"
				>
					<Lock aria-hidden className="size-4" />
					{recording.protected ? '保護を外す' : '保護する'}
				</button>
				{!active && (
					<button
						type="button"
						disabled={removeHistory.isPending || remainingFiles.length > 0}
						title={remainingFiles.length > 0 ? '先にファイルを削除してください' : undefined}
						onClick={() => {
							if (!window.confirm('この録画の履歴を削除しますか？')) return;
							action.reset();
							removeHistory.mutate();
						}}
						className="rounded-md border border-destructive/40 px-3 py-2 text-destructive text-sm disabled:opacity-50"
					>
						履歴を削除
					</button>
				)}
			</div>
			{!active && remainingFiles.length > 0 && (
				<p className="mt-1 text-muted-foreground text-xs">
					履歴を削除するには、先にファイルを削除してください（履歴の削除では動画ファイルを消しません）。
				</p>
			)}
			<p className="mt-1 text-muted-foreground text-xs">
				{recording.protected
					? '保護しています。録画ファイルの自動削除の対象になりません（手動では削除できます）。'
					: '保護すると、録画ファイルの自動削除の対象になりません。'}
			</p>
			{(action.isError || removeHistory.isError || protection.isError) && (
				<p role="alert" className="mt-2 text-destructive text-sm">
					{errorMessage(action.error ?? removeHistory.error ?? protection.error)}
				</p>
			)}

			<Section title="録画の情報">
				<dl className="divide-y rounded-card border bg-card px-3">
					<Item label="依頼日時">{formatDateTime(new Date(recording.requestedAt))}</Item>
					<Item label="開始">
						{recording.startedAt ? formatDateTime(new Date(recording.startedAt)) : '-'}
					</Item>
					<Item label="終了">
						{recording.finishedAt ? formatDateTime(new Date(recording.finishedAt)) : '-'}
					</Item>
					<Item label="録画時間">{duration !== null ? formatDuration(duration) : '-'}</Item>
					<Item label="ファイルサイズ">{formatBytes(recording.totalFileSize)}</Item>
					<Item label="画質">
						{QUALITY_LABELS[recording.quality]}
						{recording.actualQuality && `（実際：${recording.actualQuality}）`}
					</Item>
					<Item label="終了条件">{endConditionText(recording)}</Item>
					<Item label="停止理由">
						{recording.stopReason
							? (STOP_REASON_LABELS[recording.stopReason] ?? recording.stopReason)
							: '-'}
					</Item>
					<Item label="再試行回数">{recording.retryCount} 回</Item>
					<Item label="保護">{recording.protected ? 'あり（自動削除しない）' : 'なし'}</Item>
					{(recording.errorCode || recording.errorMessage) && (
						<Item label="エラー">
							<span className="text-destructive">
								{recording.errorMessage}
								{recording.errorCode && (
									<span className="block font-mono text-xs">{recording.errorCode}</span>
								)}
							</span>
						</Item>
					)}
				</dl>
			</Section>

			<Section title="ファイル">
				{recording.files.length === 0 ? (
					<p className="text-muted-foreground text-sm">ファイルはありません。</p>
				) : (
					<ul className="divide-y rounded-card border bg-card">
						{recording.files.map((file) => (
							<FileRow key={file.id} recording={recording} file={file} />
						))}
					</ul>
				)}
			</Section>

			<Section title="ログ">
				<Logs id={recording.id} />
			</Section>
		</section>
	);
}

import {
	ACTIVE_RECORDING_STATUSES,
	DEFAULT_SETTINGS,
	type RecordingResponse,
	type ScheduleResponse,
} from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { Link } from 'react-router';
import { PageHeader } from '@/components/layout/page-header';
import { ActiveRecordingRow } from '@/features/dashboard/dashboard-page';
import { useSettings } from '@/features/dashboard/queries';
import { RECORDINGS_KEY, SCHEDULES_KEY } from '@/features/events/event-effects';
import { canStopRecording, confirmStop } from '@/features/history/stop-recording';
import type { NewRecordingForm } from '@/features/new-recording/build-request';
import {
	Field,
	INPUT_CLASS,
	QUALITY_LABELS,
	RecordingOptionsFields,
} from '@/features/new-recording/recording-options-fields';
import { ApiError, apiSend, UnreachableError } from '@/lib/api';
import { toTokyoLocal } from '@/lib/datetime';
import { formatDateTime } from '@/lib/format';
import { RECORDING_STATUS_LABELS } from '@/lib/labels';
import { cn } from '@/lib/utils';
import {
	usePastSchedules,
	useScheduleRecordings,
	useUpcomingSchedules,
	useVideoTitle,
	useWaitingRecordings,
} from './queries';
import { buildDuplicate, buildScheduleUpdate, scheduleToForm } from './schedule-form';

const STATUS_LABELS: Record<ScheduleResponse['status'], string> = {
	scheduled: '予約中',
	dispatched: '実行済み',
	cancelled: '取消',
	missed: '期限超過',
	failed: '実行できず',
};

/** 終わった予約を表示する件数 */
const PAST_LIMIT = 50;

const ACTIVE = new Set<string>(ACTIVE_RECORDING_STATUSES);
const RETRYABLE = new Set(['failed', 'interrupted']);

function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) return 'Macに接続できないため、操作できませんでした。';
	if (error instanceof ApiError) return error.message;
	return '操作できませんでした。';
}

function endConditionText(schedule: ScheduleResponse): string {
	const end = schedule.endCondition;
	switch (end.type) {
		case 'stream_end':
			return '配信終了まで';
		case 'end_at':
			return `${formatDateTime(new Date(end.endAt))} まで`;
		case 'duration':
			return `${Math.round(end.durationSeconds / 60)} 分間`;
		default:
			return '手動で停止';
	}
}

function SmallButton({
	children,
	onClick,
	destructive,
	disabled,
}: {
	children: ReactNode;
	onClick: () => void;
	destructive?: boolean;
	disabled?: boolean;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			className={cn(
				'rounded-md border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50',
				destructive && 'border-destructive/40 text-destructive',
			)}
		>
			{children}
		</button>
	);
}

function useInvalidate() {
	const queryClient = useQueryClient();
	return () => {
		void queryClient.invalidateQueries({ queryKey: SCHEDULES_KEY });
		void queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY });
	};
}

function EditForm({ schedule, onDone }: { schedule: ScheduleResponse; onDone: () => void }) {
	const settings = useSettings();
	const invalidate = useInvalidate();
	const [initial] = useState<NewRecordingForm>(() => scheduleToForm(schedule));
	const [form, setForm] = useState<NewRecordingForm>(initial);
	const [validation, setValidation] = useState<string | null>(null);
	const mutation = useMutation({
		mutationFn: (body: object) =>
			apiSend<ScheduleResponse>('PATCH', `/schedules/${schedule.id}`, body),
		onSuccess: () => {
			invalidate();
			onDone();
		},
	});

	function update<K extends keyof NewRecordingForm>(key: K, value: NewRecordingForm[K]) {
		setForm((previous) => ({ ...previous, [key]: value }));
		setValidation(null);
	}

	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (mutation.isPending) return;
		mutation.reset();
		const built = buildScheduleUpdate(form, initial, schedule, new Date());
		if (!built.ok) {
			setValidation(built.message);
			return;
		}
		mutation.mutate(built.body);
	}

	return (
		<form onSubmit={onSubmit} className="mt-3 space-y-4 border-t pt-3" noValidate>
			<Field label="開始日時（日本時間）" htmlFor={`scheduledAt-${schedule.id}`}>
				<input
					id={`scheduledAt-${schedule.id}`}
					type="datetime-local"
					value={form.scheduledAt}
					onChange={(event) => update('scheduledAt', event.target.value)}
					className={INPUT_CLASS}
				/>
			</Field>
			<RecordingOptionsFields
				form={form}
				update={update}
				idPrefix={`${schedule.id}-`}
				settings={settings.data?.settings ?? DEFAULT_SETTINGS}
			/>
			{(validation || mutation.isError) && (
				<p role="alert" className="text-destructive text-sm">
					{validation ?? errorMessage(mutation.error)}
				</p>
			)}
			<div className="flex gap-2">
				<button
					type="submit"
					disabled={mutation.isPending}
					className="rounded-button bg-primary px-4 py-2 font-medium text-primary-foreground text-sm disabled:opacity-50"
				>
					{mutation.isPending ? '保存中…' : '保存'}
				</button>
				<SmallButton onClick={onDone}>やめる</SmallButton>
			</div>
		</form>
	);
}

function DuplicateForm({ schedule, onDone }: { schedule: ScheduleResponse; onDone: () => void }) {
	const invalidate = useInvalidate();
	const [scheduledAt, setScheduledAt] = useState(() => {
		const original = new Date(schedule.scheduledAt);
		// 元の日時が過ぎていれば 1 時間後を初期値にする
		return toTokyoLocal(
			original.getTime() > Date.now() ? original : new Date(Date.now() + 60 * 60_000),
		);
	});
	const [validation, setValidation] = useState<string | null>(null);
	const mutation = useMutation({
		mutationFn: (body: { scheduledAt: string }) =>
			apiSend<ScheduleResponse>('POST', `/schedules/${schedule.id}/duplicate`, body),
		onSuccess: () => {
			invalidate();
			onDone();
		},
	});

	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (mutation.isPending) return;
		mutation.reset();
		const built = buildDuplicate(scheduledAt, new Date());
		if (!built.ok) {
			setValidation(built.message);
			return;
		}
		mutation.mutate(built.body);
	}

	return (
		<form onSubmit={onSubmit} className="mt-3 space-y-3 border-t pt-3" noValidate>
			<Field label="新しい予約の開始日時（日本時間）" htmlFor={`duplicate-${schedule.id}`}>
				<input
					id={`duplicate-${schedule.id}`}
					type="datetime-local"
					value={scheduledAt}
					onChange={(event) => {
						setScheduledAt(event.target.value);
						setValidation(null);
					}}
					className={INPUT_CLASS}
				/>
			</Field>
			<p className="text-muted-foreground text-xs">
				同じ条件で新しい予約を作ります。終了日時を指定した予約は、開始日時を動かした分だけ終了日時も動きます。
			</p>
			{(validation || mutation.isError) && (
				<p role="alert" className="text-destructive text-sm">
					{validation ?? errorMessage(mutation.error)}
				</p>
			)}
			<div className="flex gap-2">
				<button
					type="submit"
					disabled={mutation.isPending}
					className="rounded-button bg-primary px-4 py-2 font-medium text-primary-foreground text-sm disabled:opacity-50"
				>
					{mutation.isPending ? '登録中…' : '予約する'}
				</button>
				<SmallButton onClick={onDone}>やめる</SmallButton>
			</div>
		</form>
	);
}

/** 実行を始めた予約の録画。予約は編集・取消できないため、録画の停止・再実行へ案内する（FR-010） */
function DispatchedRecording({ recording }: { recording: RecordingResponse }) {
	const invalidate = useInvalidate();
	const action = useMutation({
		mutationFn: (kind: 'stop' | 'retry') => apiSend('POST', `/recordings/${recording.id}/${kind}`),
		onSuccess: invalidate,
	});
	const active = ACTIVE.has(recording.status);
	return (
		<div className="mt-2 space-y-2 rounded-md bg-muted/50 p-2 text-xs">
			<p>
				録画：{RECORDING_STATUS_LABELS[recording.status]}
				{recording.errorMessage && !active && `（${recording.errorMessage}）`}
			</p>
			{active && (
				<p className="text-muted-foreground">
					実行を始めた予約は編集・取消できません。止めるときは録画を停止してください。
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				{canStopRecording(recording.status) && (
					<SmallButton
						destructive
						disabled={action.isPending}
						onClick={() => confirmStop(() => action.mutate('stop'))}
					>
						録画を停止
					</SmallButton>
				)}
				{RETRYABLE.has(recording.status) && (
					<SmallButton disabled={action.isPending} onClick={() => action.mutate('retry')}>
						再実行
					</SmallButton>
				)}
			</div>
			{action.isError && (
				<p role="alert" className="text-destructive">
					{errorMessage(action.error)}
				</p>
			)}
		</div>
	);
}

function VideoTitle({ schedule }: { schedule: ScheduleResponse }) {
	const title = useVideoTitle(schedule.url);
	return <>{title.data ?? schedule.videoId}</>;
}

type RecordingState = { recording: RecordingResponse | undefined; isError: boolean };

function ScheduleRow({
	schedule,
	recordingState,
}: {
	schedule: ScheduleResponse;
	/** 実行を始めた予約の録画。これからの予約では undefined */
	recordingState?: RecordingState;
}) {
	const [panel, setPanel] = useState<'edit' | 'duplicate' | null>(null);
	const invalidate = useInvalidate();
	const dispatched = schedule.status === 'dispatched';
	const recording = recordingState?.recording;
	const cancel = useMutation({
		mutationFn: () => apiSend('DELETE', `/schedules/${schedule.id}`),
		onSuccess: invalidate,
	});
	const editable = schedule.status === 'scheduled';
	const notRecorded = schedule.status === 'missed' || schedule.status === 'failed';

	return (
		<li className="p-3">
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<p className="font-medium text-sm">{formatDateTime(new Date(schedule.scheduledAt))}</p>
					<p className="break-words text-sm">
						{schedule.status === 'scheduled' ? (
							<VideoTitle schedule={schedule} />
						) : (
							(recording?.title ?? schedule.videoId)
						)}
					</p>
					<p className="text-muted-foreground text-xs">
						{QUALITY_LABELS[schedule.quality]} ・ {endConditionText(schedule)}
						{schedule.waitForLive && ' ・ 配信開始を待つ'}
					</p>
				</div>
				<span
					className={cn(
						'shrink-0 rounded-pill px-2 py-0.5 text-xs',
						notRecorded ? 'bg-destructive/10 text-destructive' : 'bg-muted',
					)}
				>
					{STATUS_LABELS[schedule.status]}
				</span>
			</div>

			{dispatched && recording && <DispatchedRecording recording={recording} />}
			{dispatched && recordingState?.isError && (
				<p role="alert" className="mt-2 text-destructive text-xs">
					録画の状態を取得できませんでした。
				</p>
			)}
			{notRecorded && (
				<p className="mt-2 text-muted-foreground text-xs">
					この予約は録画されませんでした。再実行するには、日時を指定して予約し直してください。
				</p>
			)}

			<div className="mt-2 flex flex-wrap gap-2">
				{editable && (
					<SmallButton onClick={() => setPanel(panel === 'edit' ? null : 'edit')}>編集</SmallButton>
				)}
				<SmallButton onClick={() => setPanel(panel === 'duplicate' ? null : 'duplicate')}>
					{notRecorded ? '再実行（予約し直す）' : '複製'}
				</SmallButton>
				{editable && (
					<SmallButton
						destructive
						disabled={cancel.isPending}
						onClick={() => {
							if (window.confirm('この予約を取り消しますか？')) cancel.mutate();
						}}
					>
						取消
					</SmallButton>
				)}
			</div>
			{cancel.isError && (
				<p role="alert" className="mt-2 text-destructive text-xs">
					{errorMessage(cancel.error)}
				</p>
			)}
			{panel === 'edit' && editable && (
				<EditForm schedule={schedule} onDone={() => setPanel(null)} />
			)}
			{panel === 'duplicate' && <DuplicateForm schedule={schedule} onDone={() => setPanel(null)} />}
		</li>
	);
}

function ScheduleList({
	query,
	empty,
	recordings,
}: {
	query: { data?: { items: ScheduleResponse[] }; isPending: boolean; isError: boolean };
	empty: string;
	recordings?: { data?: Map<string, RecordingResponse>; isError: boolean };
}) {
	if (query.isPending) return <p className="text-muted-foreground text-sm">読み込み中…</p>;
	if (!query.data) {
		return (
			<p role="alert" className="text-destructive text-sm">
				予約を取得できませんでした。
			</p>
		);
	}
	if (query.data.items.length === 0)
		return <p className="text-muted-foreground text-sm">{empty}</p>;
	return (
		<ul className="divide-y rounded-card border bg-card">
			{query.data.items.map((schedule) => (
				<ScheduleRow
					key={schedule.id}
					schedule={schedule}
					recordingState={
						recordings
							? { recording: recordings.data?.get(schedule.id), isError: recordings.isError }
							: undefined
					}
				/>
			))}
		</ul>
	);
}

/** 配信開始待機で登録し、配信の開始を待っている録画（§12.5）。始まったらホームの録画中に移る */
function WaitingRecordings() {
	const waiting = useWaitingRecordings();
	if (!waiting.data) {
		return waiting.isError ? (
			<p role="alert" className="text-destructive text-sm">
				配信開始を待っている録画を取得できませんでした。
			</p>
		) : (
			<p className="text-muted-foreground text-sm">読み込み中…</p>
		);
	}
	if (waiting.data.length === 0) {
		return <p className="text-muted-foreground text-sm">配信開始を待っている録画はありません。</p>;
	}
	return (
		<ul className="divide-y rounded-card border bg-card">
			{waiting.data.map((recording) => (
				<ActiveRecordingRow key={recording.id} recording={recording} />
			))}
		</ul>
	);
}

/** 予約画面（要件定義 §12.5、FR-010） */
export function SchedulesPage() {
	const upcoming = useUpcomingSchedules();
	const past = usePastSchedules(PAST_LIMIT);
	const dispatchedIds = (past.data?.items ?? [])
		.filter((item) => item.status === 'dispatched')
		.map((item) => item.id);
	const recordings = useScheduleRecordings(dispatchedIds);

	return (
		<section>
			<PageHeader title="予約">
				<Link
					to="/recordings/new?mode=schedule"
					className="flex items-center gap-1 rounded-button bg-primary px-3 py-2 font-medium text-primary-foreground text-sm"
				>
					<Plus aria-hidden className="size-4" />
					予約を追加
				</Link>
			</PageHeader>
			<h2 className="mb-2 font-bold text-base">これからの予約</h2>
			<ScheduleList query={upcoming} empty="予約はありません。" />
			<section aria-labelledby="waiting-recordings-heading">
				<h2 id="waiting-recordings-heading" className="mt-6 mb-2 font-bold text-base">
					配信開始を待っている録画
				</h2>
				<WaitingRecordings />
			</section>
			<h2 className="mt-6 mb-2 font-bold text-base">終わった予約</h2>
			<ScheduleList query={past} empty="終わった予約はありません。" recordings={recordings} />
		</section>
	);
}

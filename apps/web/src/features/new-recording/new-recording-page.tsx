import {
	type CreateRecordingResponse,
	DEFAULT_SETTINGS,
	RECORDING_QUALITIES,
	type RecordingQuality,
	type ScheduleResponse,
	type Settings,
} from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { PageHeader } from '@/components/layout/page-header';
import { useSettings, useStorageStatus } from '@/features/dashboard/queries';
import { RECORDINGS_KEY, SCHEDULES_KEY } from '@/features/events/event-effects';
import { ApiError, apiRequest, jsonBody, UnreachableError } from '@/lib/api';
import { toTokyoLocal } from '@/lib/datetime';
import { formatDateTime } from '@/lib/format';
import { RECORDING_STATUS_LABELS } from '@/lib/labels';
import {
	type BuiltRequest,
	buildRequest,
	type EndType,
	type NewRecordingForm,
	type RecordingMode,
} from './build-request';
import { Field, INPUT_CLASS, RecordingOptionsFields } from './recording-options-fields';
import { VideoPreview } from './video-preview';

const MODE_OPTIONS: { value: RecordingMode; label: string; description: string }[] = [
	{ value: 'now', label: '即時録画', description: '配信中のライブをすぐに録画します' },
	{ value: 'wait', label: '配信開始待機', description: '配信が始まるまで待ってから録画します' },
	{ value: 'schedule', label: '予約録画', description: '指定した日時に録画を始めます' },
];

type SubmitResult =
	| { kind: 'recording'; data: CreateRecordingResponse }
	| { kind: 'schedule'; data: ScheduleResponse; replayed: boolean };

function initialForm(settings: Settings, now: Date, mode: RecordingMode | null): NewRecordingForm {
	return {
		url: '',
		mode: mode ?? (settings.default_wait_for_live ? 'wait' : 'now'),
		scheduledAt: toTokyoLocal(new Date(now.getTime() + 60 * 60_000)),
		endType: settings.default_end_condition,
		endAt: '',
		durationMinutes: '',
		quality: settings.default_quality,
		liveFromStart: settings.default_live_from_start,
		waitForLive: settings.default_wait_for_live,
		maxWaitMinutes: '',
		notificationEnabled: false,
	};
}

async function submit(request: Extract<BuiltRequest, { ok: true }>): Promise<SubmitResult> {
	if (request.kind === 'recording') {
		const { data } = await apiRequest<CreateRecordingResponse>(
			'/recordings',
			jsonBody('POST', request.body),
		);
		return { kind: 'recording', data };
	}
	const { status, data } = await apiRequest<ScheduleResponse>(
		'/schedules',
		jsonBody('POST', request.body),
	);
	// 同じ内容の予約が登録済みなら 200 で既存の予約が返る（api.md §4.3）
	return { kind: 'schedule', data, replayed: status === 200 };
}

function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) {
		return 'Macに接続できないため、登録されていません。接続を確かめてからもう一度送信してください。';
	}
	if (error instanceof ApiError) return error.message;
	return '登録できませんでした。';
}

function ResultPanel({ result }: { result: SubmitResult }) {
	if (result.kind === 'recording') {
		return (
			<div role="status" className="rounded-card border border-primary/40 bg-primary/5 p-4 text-sm">
				<p className="font-medium">
					録画を受け付けました（{RECORDING_STATUS_LABELS[result.data.status]}）
				</p>
				<p className="mt-1 text-muted-foreground">
					録画の状況は
					<Link to="/" className="mx-1 underline">
						ホーム
					</Link>
					で確認できます。
				</p>
			</div>
		);
	}
	return (
		<div role="status" className="rounded-card border border-primary/40 bg-primary/5 p-4 text-sm">
			<p className="font-medium">
				{result.replayed ? '同じ内容の予約が登録済みです' : '予約を登録しました'}：
				{formatDateTime(new Date(result.data.scheduledAt))}
			</p>
			<p className="mt-1 text-muted-foreground">
				<Link to="/schedules" className="underline">
					予約の一覧
				</Link>
				で確認できます。
			</p>
		</div>
	);
}

function NewRecordingFormView({ settings }: { settings: Settings }) {
	const queryClient = useQueryClient();
	const storage = useStorageStatus();
	const [params] = useSearchParams();
	// 予約画面の「予約を追加」からは予約録画を選んだ状態で開く
	const [form, setForm] = useState(() =>
		initialForm(settings, new Date(), params.get('mode') === 'schedule' ? 'schedule' : null),
	);
	const [validation, setValidation] = useState<string | null>(null);
	const mutation = useMutation({
		mutationFn: submit,
		onSuccess: (result) => {
			void queryClient.invalidateQueries({
				queryKey: result.kind === 'recording' ? RECORDINGS_KEY : SCHEDULES_KEY,
			});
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
		const request = buildRequest(form, new Date());
		if (!request.ok) {
			setValidation(request.message);
			return;
		}
		mutation.mutate(request);
	}

	return (
		<form onSubmit={onSubmit} className="max-w-xl space-y-5" noValidate>
			<Field label="YouTube の URL" htmlFor="url">
				<input
					id="url"
					type="url"
					inputMode="url"
					autoComplete="off"
					placeholder="https://www.youtube.com/watch?v=..."
					value={form.url}
					onChange={(event) => update('url', event.target.value)}
					className={INPUT_CLASS}
				/>
			</Field>
			<VideoPreview url={form.url} />

			<fieldset className="space-y-2">
				<legend className="mb-2 font-medium text-sm">録画の方法</legend>
				{MODE_OPTIONS.map((option) => (
					<label
						key={option.value}
						className="flex items-start gap-2 rounded-md border p-3 text-sm has-checked:border-primary"
					>
						<input
							type="radio"
							name="mode"
							value={option.value}
							checked={form.mode === option.value}
							onChange={() => update('mode', option.value)}
							className="mt-0.5 size-4"
						/>
						<span>
							<span className="font-medium">{option.label}</span>
							<span className="block text-muted-foreground text-xs">{option.description}</span>
						</span>
					</label>
				))}
			</fieldset>

			{form.mode === 'schedule' && (
				<Field label="開始日時（日本時間）" htmlFor="scheduledAt">
					<input
						id="scheduledAt"
						type="datetime-local"
						value={form.scheduledAt}
						onChange={(event) => update('scheduledAt', event.target.value)}
						className={INPUT_CLASS}
					/>
				</Field>
			)}

			<RecordingOptionsFields form={form} update={update} settings={settings} />

			<Field label="保存先" htmlFor="storage">
				{/* 保存先は Mac 上で設定した許可ルートから選ぶ（§15.7）。Web UI からは追加できない */}
				<select id="storage" disabled className={INPUT_CLASS}>
					<option>{storage.data?.root ?? (storage.isError ? '確認できません' : '…')}</option>
				</select>
			</Field>

			{(validation || mutation.isError) && (
				<p role="alert" className="text-destructive text-sm">
					{validation ?? errorMessage(mutation.error)}
				</p>
			)}
			{mutation.isSuccess && <ResultPanel result={mutation.data} />}

			<button
				type="submit"
				disabled={mutation.isPending}
				className="h-11 w-full rounded-button bg-primary font-medium text-primary-foreground text-sm hover:bg-primary/90 disabled:opacity-50"
			>
				{mutation.isPending ? '送信中…' : form.mode === 'schedule' ? '予約する' : '録画する'}
			</button>
		</form>
	);
}

/** 新規録画画面（要件定義 §12.4） */
export function NewRecordingPage() {
	const settings = useSettings();
	return (
		<section>
			<PageHeader title="新規録画" />
			{settings.isPending ? (
				<p className="text-muted-foreground text-sm" role="status">
					読み込み中…
				</p>
			) : (
				<>
					{settings.isError && (
						<p role="status" className="mb-4 text-muted-foreground text-sm">
							設定を読めなかったため、入力の初期値に標準の値を使っています。
						</p>
					)}
					<NewRecordingFormView settings={settings.data?.settings ?? DEFAULT_SETTINGS} />
				</>
			)}
		</section>
	);
}

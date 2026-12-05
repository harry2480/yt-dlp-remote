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
import { Link } from 'react-router';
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
import { VideoPreview } from './video-preview';

const QUALITY_LABELS: Record<RecordingQuality, string> = {
	best: '最高画質',
	'2160p': '2160p（4K）',
	'1440p': '1440p',
	'1080p': '1080p',
	'720p': '720p',
	'480p': '480p',
	audio_only: '音声のみ',
};

const MODE_OPTIONS: { value: RecordingMode; label: string; description: string }[] = [
	{ value: 'now', label: '即時録画', description: '配信中のライブをすぐに録画します' },
	{ value: 'wait', label: '配信開始待機', description: '配信が始まるまで待ってから録画します' },
	{ value: 'schedule', label: '予約録画', description: '指定した日時に録画を始めます' },
];

const END_OPTIONS: { value: EndType; label: string }[] = [
	{ value: 'stream_end', label: '配信終了まで' },
	{ value: 'end_at', label: '終了日時を指定' },
	{ value: 'duration', label: '録画時間を指定' },
	{ value: 'manual', label: '手動で停止' },
];

const INPUT_CLASS =
	'h-11 w-full rounded-input border bg-background px-3 text-base outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

type SubmitResult =
	| { kind: 'recording'; data: CreateRecordingResponse }
	| { kind: 'schedule'; data: ScheduleResponse; replayed: boolean };

function initialForm(settings: Settings, now: Date): NewRecordingForm {
	return {
		url: '',
		mode: settings.default_wait_for_live ? 'wait' : 'now',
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

function Field({
	label,
	htmlFor,
	children,
}: {
	label: string;
	htmlFor?: string;
	children: ReactNode;
}) {
	return (
		<div className="space-y-2">
			<label htmlFor={htmlFor} className="block font-medium text-sm">
				{label}
			</label>
			{children}
		</div>
	);
}

function Checkbox({
	checked,
	onChange,
	children,
}: {
	checked: boolean;
	onChange: (value: boolean) => void;
	children: ReactNode;
}) {
	return (
		<label className="flex items-center gap-2 text-sm">
			<input
				type="checkbox"
				checked={checked}
				onChange={(event) => onChange(event.target.checked)}
				className="size-4"
			/>
			{children}
		</label>
	);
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
	const [form, setForm] = useState(() => initialForm(settings, new Date()));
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

	const waits = form.mode === 'wait' || (form.mode === 'schedule' && form.waitForLive);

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

			<Field label="終了条件" htmlFor="endType">
				<select
					id="endType"
					value={form.endType}
					onChange={(event) => update('endType', event.target.value as EndType)}
					className={INPUT_CLASS}
				>
					{END_OPTIONS.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</select>
			</Field>
			{form.endType === 'end_at' && (
				<Field label="終了日時（日本時間）" htmlFor="endAt">
					<input
						id="endAt"
						type="datetime-local"
						value={form.endAt}
						onChange={(event) => update('endAt', event.target.value)}
						className={INPUT_CLASS}
					/>
				</Field>
			)}
			{form.endType === 'duration' && (
				<Field label="録画時間（分）" htmlFor="durationMinutes">
					<input
						id="durationMinutes"
						type="number"
						inputMode="numeric"
						min={1}
						max={1440}
						value={form.durationMinutes}
						onChange={(event) => update('durationMinutes', event.target.value)}
						className={INPUT_CLASS}
					/>
				</Field>
			)}

			<Field label="画質" htmlFor="quality">
				<select
					id="quality"
					value={form.quality}
					onChange={(event) => update('quality', event.target.value as RecordingQuality)}
					className={INPUT_CLASS}
				>
					{RECORDING_QUALITIES.map((quality) => (
						<option key={quality} value={quality}>
							{QUALITY_LABELS[quality]}
						</option>
					))}
				</select>
			</Field>

			<div className="space-y-3">
				<Checkbox checked={form.liveFromStart} onChange={(value) => update('liveFromStart', value)}>
					配信開始時点から録画する
				</Checkbox>
				{form.mode === 'schedule' && (
					<Checkbox checked={form.waitForLive} onChange={(value) => update('waitForLive', value)}>
						開始日時に配信が始まっていなければ待つ
					</Checkbox>
				)}
				<Checkbox
					checked={form.notificationEnabled}
					onChange={(value) => update('notificationEnabled', value)}
				>
					録画の開始・終了を通知する
				</Checkbox>
			</div>

			{waits && (
				<Field label="配信開始を待つ時間（分、空欄なら既定値）" htmlFor="maxWaitMinutes">
					<input
						id="maxWaitMinutes"
						type="number"
						inputMode="numeric"
						min={1}
						max={1440}
						placeholder={
							settings.max_live_wait >= 60
								? String(Math.round(settings.max_live_wait / 60))
								: undefined
						}
						value={form.maxWaitMinutes}
						onChange={(event) => update('maxWaitMinutes', event.target.value)}
						className={INPUT_CLASS}
					/>
				</Field>
			)}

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

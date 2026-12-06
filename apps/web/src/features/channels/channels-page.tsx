import {
	type ChannelResponse,
	DEFAULT_SETTINGS,
	RECORDING_QUALITIES,
	type RecordingQuality,
} from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { PageHeader } from '@/components/layout/page-header';
import { useSettings } from '@/features/dashboard/queries';
import {
	Field,
	INPUT_CLASS,
	QUALITY_LABELS,
} from '@/features/new-recording/recording-options-fields';
import { ApiError, apiSend, UnreachableError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
	buildChannelCreate,
	buildChannelUpdate,
	type ChannelForm,
	channelToForm,
	emptyChannelForm,
} from './channel-form';
import { CHANNELS_KEY, useChannels } from './queries';

function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) return 'Macに接続できないため、操作できませんでした。';
	if (error instanceof ApiError) return error.message;
	return '操作できませんでした。';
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

const TEXTAREA_CLASS =
	'min-h-24 w-full rounded-input border bg-background px-3 py-2 text-base outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

function useInvalidate() {
	const queryClient = useQueryClient();
	// Promise を返す。onSuccess に渡すと、一覧の再取得が終わるまで mutation が完了しないので、
	// 古い表示のまま同じ操作を送り直すことを防げる
	return () => queryClient.invalidateQueries({ queryKey: CHANNELS_KEY });
}

/** チャンネルの入力欄（登録と編集で共有する） */
function ChannelFields({
	form,
	update,
	editing,
}: {
	form: ChannelForm;
	update: <K extends keyof ChannelForm>(key: K, value: ChannelForm[K]) => void;
	/** 編集ではチャンネル ID を変えられない */
	editing: boolean;
}) {
	const id = useId();
	return (
		<>
			<Field label="チャンネル ID または チャンネルの URL" htmlFor={`${id}-channel`}>
				<input
					id={`${id}-channel`}
					value={form.channel}
					onChange={(event) => update('channel', event.target.value)}
					readOnly={editing}
					placeholder="UC… または https://www.youtube.com/channel/UC…"
					autoComplete="off"
					autoCapitalize="off"
					spellCheck={false}
					className={cn(INPUT_CLASS, editing && 'bg-muted text-muted-foreground')}
				/>
			</Field>
			{!editing && (
				<p className="text-muted-foreground text-xs">
					@で始まるハンドルの URL
					には対応していません。チャンネルの概要にある「チャンネルを共有」から ID をコピーできます。
				</p>
			)}
			<Field label="名前（表示用）" htmlFor={`${id}-name`}>
				<input
					id={`${id}-name`}
					value={form.name}
					onChange={(event) => update('name', event.target.value)}
					maxLength={100}
					className={INPUT_CLASS}
				/>
			</Field>
			<Field label="画質" htmlFor={`${id}-quality`}>
				<select
					id={`${id}-quality`}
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
			<Field label="含むキーワード（1 行に 1 つ）" htmlFor={`${id}-include`}>
				<textarea
					id={`${id}-include`}
					value={form.includeKeywords}
					onChange={(event) => update('includeKeywords', event.target.value)}
					className={TEXTAREA_CLASS}
				/>
			</Field>
			<p className="text-muted-foreground text-xs">
				タイトルにどれか 1 つを含む配信だけを録画します。空欄ならすべての配信が対象です。
			</p>
			<Field label="除外キーワード（1 行に 1 つ）" htmlFor={`${id}-exclude`}>
				<textarea
					id={`${id}-exclude`}
					value={form.excludeKeywords}
					onChange={(event) => update('excludeKeywords', event.target.value)}
					className={TEXTAREA_CLASS}
				/>
			</Field>
			<p className="text-muted-foreground text-xs">
				タイトルに含む配信は、含むキーワードに一致しても録画しません。大文字・小文字、全角・半角は区別しません。
			</p>
			<label className="flex items-center gap-2 text-sm">
				<input
					type="checkbox"
					checked={form.enabled}
					onChange={(event) => update('enabled', event.target.checked)}
					className="size-4"
				/>
				監視する（有効）
			</label>
		</>
	);
}

function ChannelEditor({
	initial,
	submitLabel,
	pendingLabel,
	editing,
	onSubmit,
	onCancel,
	pending,
	error,
}: {
	initial: ChannelForm;
	submitLabel: string;
	pendingLabel: string;
	editing: boolean;
	/** 入力を検証し、送れない場合はメッセージを返す */
	onSubmit: (form: ChannelForm) => string | null;
	onCancel: () => void;
	pending: boolean;
	error: unknown;
}) {
	const [form, setForm] = useState<ChannelForm>(initial);
	const [validation, setValidation] = useState<string | null>(null);

	function update<K extends keyof ChannelForm>(key: K, value: ChannelForm[K]) {
		setForm((previous) => ({ ...previous, [key]: value }));
		setValidation(null);
	}

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending) return;
		setValidation(onSubmit(form));
	}

	return (
		<form onSubmit={submit} className="space-y-4" noValidate>
			<ChannelFields form={form} update={update} editing={editing} />
			{(validation || error != null) && (
				<p role="alert" className="text-destructive text-sm">
					{validation ?? errorMessage(error)}
				</p>
			)}
			<div className="flex gap-2">
				<button
					type="submit"
					disabled={pending}
					className="rounded-button bg-primary px-4 py-2 font-medium text-primary-foreground text-sm disabled:opacity-50"
				>
					{pending ? pendingLabel : submitLabel}
				</button>
				<SmallButton onClick={onCancel}>やめる</SmallButton>
			</div>
		</form>
	);
}

function CreateChannel({ onDone }: { onDone: () => void }) {
	const settings = useSettings();
	const invalidate = useInvalidate();
	const mutation = useMutation({
		mutationFn: (body: object) => apiSend<ChannelResponse>('POST', '/channels', body),
		onSuccess: () => {
			invalidate();
			onDone();
		},
	});
	// 設定の取得が終わる前にフォームを作ると、保存済みの既定画質ではなく 1080p で初期化されてしまう。
	// 取得に失敗した場合だけ既定値で続ける
	if (settings.isPending) {
		return (
			<section className="mb-6 rounded-card border bg-card p-4">
				<p className="text-muted-foreground text-sm">設定を読み込んでいます…</p>
			</section>
		);
	}
	const quality = (settings.data?.settings ?? DEFAULT_SETTINGS).default_quality;
	return (
		<section className="mb-6 rounded-card border bg-card p-4">
			<h2 className="mb-3 font-bold text-base">チャンネルを登録</h2>
			<ChannelEditor
				initial={emptyChannelForm(quality)}
				submitLabel="登録"
				pendingLabel="登録中…"
				editing={false}
				pending={mutation.isPending}
				error={mutation.error}
				onCancel={onDone}
				onSubmit={(form) => {
					mutation.reset();
					const built = buildChannelCreate(form);
					if (!built.ok) return built.message;
					mutation.mutate(built.body);
					return null;
				}}
			/>
		</section>
	);
}

function EditChannel({ channel, onDone }: { channel: ChannelResponse; onDone: () => void }) {
	const invalidate = useInvalidate();
	const [initial] = useState(() => channelToForm(channel));
	const mutation = useMutation({
		mutationFn: (body: object) =>
			apiSend<ChannelResponse>('PATCH', `/channels/${channel.id}`, body),
		onSuccess: () => {
			invalidate();
			onDone();
		},
	});
	return (
		<div className="mt-3 border-t pt-3">
			<ChannelEditor
				initial={initial}
				submitLabel="保存"
				pendingLabel="保存中…"
				editing
				pending={mutation.isPending}
				error={mutation.error}
				onCancel={onDone}
				onSubmit={(form) => {
					mutation.reset();
					const built = buildChannelUpdate(form, initial);
					if (!built.ok) return built.message;
					mutation.mutate(built.body);
					return null;
				}}
			/>
		</div>
	);
}

function KeywordList({ label, keywords }: { label: string; keywords: string[] }) {
	if (keywords.length === 0) return null;
	return (
		<p className="break-words text-muted-foreground text-xs">
			{label}：{keywords.join('、')}
		</p>
	);
}

function ChannelRow({ channel }: { channel: ChannelResponse }) {
	const [editing, setEditing] = useState(false);
	const invalidate = useInvalidate();
	const toggle = useMutation({
		mutationFn: (enabled: boolean) =>
			apiSend<ChannelResponse>('PATCH', `/channels/${channel.id}`, { enabled }),
		onSuccess: invalidate,
	});
	const remove = useMutation({
		mutationFn: () => apiSend('DELETE', `/channels/${channel.id}`),
		onSuccess: invalidate,
	});
	const actionError = toggle.error ?? remove.error;

	return (
		<li className="p-3">
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0 space-y-0.5">
					<p className="break-words font-medium text-sm">{channel.name}</p>
					<p className="break-all text-muted-foreground text-xs">{channel.youtubeChannelId}</p>
					<p className="text-muted-foreground text-xs">{QUALITY_LABELS[channel.quality]}</p>
					<KeywordList label="含む" keywords={channel.includeKeywords} />
					<KeywordList label="除外" keywords={channel.excludeKeywords} />
					{channel.lastCheckedAt && (
						<p className="text-muted-foreground text-xs">
							最終確認：{formatDateTime(new Date(channel.lastCheckedAt))}
						</p>
					)}
					{channel.lastError && (
						<p className="break-words text-destructive text-xs">
							確認エラー（{channel.consecutiveErrors} 回連続）：{channel.lastError}
						</p>
					)}
				</div>
				<span
					className={cn(
						'shrink-0 rounded-pill px-2 py-0.5 text-xs',
						channel.enabled ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground',
					)}
				>
					{channel.enabled ? '有効' : '無効'}
				</span>
			</div>
			<div className="mt-2 flex flex-wrap gap-2">
				<SmallButton onClick={() => setEditing(!editing)}>編集</SmallButton>
				<SmallButton disabled={toggle.isPending} onClick={() => toggle.mutate(!channel.enabled)}>
					{channel.enabled ? '無効にする' : '有効にする'}
				</SmallButton>
				<SmallButton
					destructive
					disabled={remove.isPending}
					onClick={() => {
						if (
							window.confirm(
								`「${channel.name}」の登録を削除しますか？録画済みの動画は削除されません。`,
							)
						) {
							remove.mutate();
						}
					}}
				>
					削除
				</SmallButton>
			</div>
			{actionError && (
				<p role="alert" className="mt-2 text-destructive text-xs">
					{errorMessage(actionError)}
				</p>
			)}
			{editing && <EditChannel channel={channel} onDone={() => setEditing(false)} />}
		</li>
	);
}

/** チャンネル画面（要件定義 FR-014）。監視するチャンネルを登録・編集する */
export function ChannelsPage() {
	const channels = useChannels();
	const [creating, setCreating] = useState(false);

	return (
		<section>
			<PageHeader title="チャンネル">
				{!creating && (
					<button
						type="button"
						onClick={() => setCreating(true)}
						className="flex items-center gap-1 rounded-button bg-primary px-3 py-2 font-medium text-primary-foreground text-sm"
					>
						<Plus aria-hidden className="size-4" />
						チャンネルを登録
					</button>
				)}
			</PageHeader>
			<p className="mb-4 text-muted-foreground text-sm">
				登録したチャンネルで公開のライブ配信が始まったら自動で録画します（監視の機能は準備中です）。
			</p>
			{creating && <CreateChannel onDone={() => setCreating(false)} />}
			{channels.isPending ? (
				<p className="text-muted-foreground text-sm">読み込み中…</p>
			) : !channels.data ? (
				<p role="alert" className="text-destructive text-sm">
					チャンネルを取得できませんでした。
				</p>
			) : channels.data.items.length === 0 ? (
				<p className="text-muted-foreground text-sm">登録したチャンネルはありません。</p>
			) : (
				<ul className="divide-y rounded-card border bg-card">
					{channels.data.items.map((channel) => (
						<ChannelRow key={channel.id} channel={channel} />
					))}
				</ul>
			)}
		</section>
	);
}

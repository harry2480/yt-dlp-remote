import { type ChannelRuleResponse, isChannelRuleExpired } from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import { Field, INPUT_CLASS } from '@/features/new-recording/recording-options-fields';
import { apiSend } from '@/lib/api';
import { cn } from '@/lib/utils';
import {
	buildChannelRuleCreate,
	buildChannelRuleUpdate,
	type ChannelRuleForm,
	channelRuleToForm,
	dayLabel,
	describeChannelRule,
	describeMonitoringState,
	emptyChannelRuleForm,
	WEEKDAY_ORDER,
} from './channel-rule-form';
import { errorMessage, SmallButton } from './channel-ui';
import { channelRulesKey, useChannelRules } from './queries';

function useInvalidateRules(channelId: string) {
	const queryClient = useQueryClient();
	// Promise を返し、一覧の再取得が終わるまで mutation を完了させない（古い表示のまま送り直すのを防ぐ）
	return () => queryClient.invalidateQueries({ queryKey: channelRulesKey(channelId) });
}

/** 時間帯の入力欄（登録と編集で共有する） */
function RuleFields({
	form,
	update,
}: {
	form: ChannelRuleForm;
	update: <K extends keyof ChannelRuleForm>(key: K, value: ChannelRuleForm[K]) => void;
}) {
	const id = useId();
	function toggleDay(day: number, checked: boolean) {
		const rest = form.daysOfWeek.filter((d) => d !== day);
		update('daysOfWeek', checked ? [...rest, day] : rest);
	}
	const everyDay = form.daysOfWeek.length === 7;
	return (
		<>
			<fieldset className="space-y-1">
				<legend className="font-medium text-sm">曜日</legend>
				<div className="flex flex-wrap gap-x-3 gap-y-1">
					<label className="flex items-center gap-1 text-sm">
						<input
							type="checkbox"
							checked={everyDay}
							onChange={(event) =>
								update('daysOfWeek', event.target.checked ? [0, 1, 2, 3, 4, 5, 6] : [])
							}
							className="size-4"
						/>
						毎日
					</label>
					{WEEKDAY_ORDER.map((day) => (
						<label key={day} className="flex items-center gap-1 text-sm">
							<input
								type="checkbox"
								checked={form.daysOfWeek.includes(day)}
								onChange={(event) => toggleDay(day, event.target.checked)}
								className="size-4"
							/>
							{dayLabel(day)}
						</label>
					))}
				</div>
			</fieldset>
			<p className="text-muted-foreground text-xs">
				日をまたぐ時間帯は、開始時刻の曜日で判定します（例：金曜 23:00 から 3 時間なら土曜 2:00
				まで）。
			</p>
			<Field label="開始時刻（日本時間）" htmlFor={`${id}-start`}>
				<input
					id={`${id}-start`}
					type="time"
					value={form.startTime}
					onChange={(event) => update('startTime', event.target.value)}
					className={INPUT_CLASS}
				/>
			</Field>
			<div className="flex gap-2">
				<Field label="長さ（時間）" htmlFor={`${id}-hours`}>
					<input
						id={`${id}-hours`}
						type="number"
						inputMode="numeric"
						min={0}
						max={24}
						value={form.hours}
						onChange={(event) => update('hours', event.target.value)}
						className={INPUT_CLASS}
					/>
				</Field>
				<Field label="（分）" htmlFor={`${id}-minutes`}>
					<input
						id={`${id}-minutes`}
						type="number"
						inputMode="numeric"
						min={0}
						max={59}
						value={form.minutes}
						onChange={(event) => update('minutes', event.target.value)}
						className={INPUT_CLASS}
					/>
				</Field>
			</div>
			<Field label="有効期限（空欄なら無期限）" htmlFor={`${id}-until`}>
				<input
					id={`${id}-until`}
					type="date"
					value={form.validUntil}
					onChange={(event) => update('validUntil', event.target.value)}
					className={INPUT_CLASS}
				/>
			</Field>
			<p className="text-muted-foreground text-xs">
				期限の日の終わり（日本時間）まで有効です。有効な時間帯がすべて期限切れになると、このチャンネルの監視をやめます。
			</p>
			<label className="flex items-center gap-2 text-sm">
				<input
					type="checkbox"
					checked={form.enabled}
					onChange={(event) => update('enabled', event.target.checked)}
					className="size-4"
				/>
				このルールを使う（有効）
			</label>
		</>
	);
}

function RuleEditor({
	initial,
	submitLabel,
	pendingLabel,
	onSubmit,
	onCancel,
	pending,
	error,
}: {
	initial: ChannelRuleForm;
	submitLabel: string;
	pendingLabel: string;
	/** 入力を検証し、送れない場合はメッセージを返す */
	onSubmit: (form: ChannelRuleForm) => string | null;
	onCancel: () => void;
	pending: boolean;
	error: unknown;
}) {
	const [form, setForm] = useState<ChannelRuleForm>(initial);
	const [validation, setValidation] = useState<string | null>(null);

	function update<K extends keyof ChannelRuleForm>(key: K, value: ChannelRuleForm[K]) {
		setForm((previous) => ({ ...previous, [key]: value }));
		setValidation(null);
	}

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending) return;
		setValidation(onSubmit(form));
	}

	return (
		<form onSubmit={submit} className="space-y-3 rounded-md border p-3" noValidate>
			<RuleFields form={form} update={update} />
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

function CreateRule({ channelId, onDone }: { channelId: string; onDone: () => void }) {
	const invalidate = useInvalidateRules(channelId);
	const mutation = useMutation({
		mutationFn: (body: object) =>
			apiSend<ChannelRuleResponse>('POST', `/channels/${channelId}/rules`, body),
		onSuccess: async () => {
			await invalidate();
			onDone();
		},
	});
	return (
		<RuleEditor
			initial={emptyChannelRuleForm()}
			submitLabel="追加"
			pendingLabel="追加中…"
			pending={mutation.isPending}
			error={mutation.error}
			onCancel={onDone}
			onSubmit={(form) => {
				mutation.reset();
				const built = buildChannelRuleCreate(form);
				if (!built.ok) return built.message;
				mutation.mutate(built.body);
				return null;
			}}
		/>
	);
}

function RuleRow({ rule }: { rule: ChannelRuleResponse }) {
	const [editing, setEditing] = useState(false);
	const [initial, setInitial] = useState(() => channelRuleToForm(rule));
	const invalidate = useInvalidateRules(rule.channelId);
	const path = `/channels/${rule.channelId}/rules/${rule.id}`;
	const update = useMutation({
		mutationFn: (body: object) => apiSend<ChannelRuleResponse>('PATCH', path, body),
		onSuccess: async () => {
			await invalidate();
			setEditing(false);
		},
	});
	const remove = useMutation({
		mutationFn: () => apiSend('DELETE', path),
		onSuccess: invalidate,
	});
	const expired = isChannelRuleExpired(rule, new Date());
	const inactive = !rule.enabled || expired;

	return (
		<li className="py-2">
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0 space-y-0.5">
					<p className={cn('text-sm', inactive && 'text-muted-foreground')}>
						{describeChannelRule(rule)}
					</p>
					<p className="text-muted-foreground text-xs">
						{rule.validUntil ? `${rule.validUntil} まで` : '期限なし'}
						{expired && '（期限切れ）'}
						{!rule.enabled && '・無効'}
					</p>
				</div>
				<div className="flex shrink-0 gap-2">
					<SmallButton
						onClick={() => {
							if (!editing) {
								setInitial(channelRuleToForm(rule));
								update.reset();
							}
							setEditing(!editing);
						}}
					>
						編集
					</SmallButton>
					<SmallButton
						destructive
						disabled={remove.isPending}
						onClick={() => {
							if (window.confirm('この時間帯を削除しますか？録画中の録画は止まりません。')) {
								remove.mutate();
							}
						}}
					>
						削除
					</SmallButton>
				</div>
			</div>
			{remove.error != null && (
				<p role="alert" className="mt-1 text-destructive text-xs">
					{errorMessage(remove.error)}
				</p>
			)}
			{editing && (
				<div className="mt-2">
					<RuleEditor
						initial={initial}
						submitLabel="保存"
						pendingLabel="保存中…"
						pending={update.isPending}
						error={update.error}
						onCancel={() => setEditing(false)}
						onSubmit={(form) => {
							update.reset();
							const built = buildChannelRuleUpdate(form, initial);
							if (!built.ok) return built.message;
							update.mutate(built.body);
							return null;
						}}
					/>
				</div>
			)}
		</li>
	);
}

/**
 * チャンネルの定期録画ルール（監視する時間帯、要件定義 FR-015）。
 * 有効なルールが無ければ常に監視し、あればどれかの時間帯の中だけ監視する
 */
export function ChannelRules({ channelId }: { channelId: string }) {
	const rules = useChannelRules(channelId);
	const [creating, setCreating] = useState(false);
	const items = rules.data?.items ?? [];

	return (
		<div className="mt-3 border-t pt-2">
			<div className="flex items-center justify-between gap-2">
				<p className="font-medium text-xs">監視する時間帯</p>
				{!creating && <SmallButton onClick={() => setCreating(true)}>時間帯を追加</SmallButton>}
			</div>
			{rules.isPending ? (
				<p className="text-muted-foreground text-xs">読み込み中…</p>
			) : !rules.data ? (
				<p role="alert" className="text-destructive text-xs">
					時間帯を取得できませんでした。
				</p>
			) : (
				<>
					{items.length > 0 && (
						<ul className="divide-y">
							{items.map((rule) => (
								<RuleRow key={rule.id} rule={rule} />
							))}
						</ul>
					)}
					<p className="text-muted-foreground text-xs">{describeMonitoringState(items)}</p>
					{items.length > 0 && (
						<p className="text-muted-foreground text-xs">
							時間帯が終わっても、録画中の録画は配信終了まで続けます。
						</p>
					)}
				</>
			)}
			{creating && (
				<div className="mt-2">
					<CreateRule channelId={channelId} onDone={() => setCreating(false)} />
				</div>
			)}
		</div>
	);
}

import {
	type EditableSettings,
	RECORDING_QUALITIES,
	type Settings,
	SLEEP_PREVENTION_MODES,
	type UpdateSettingsRequest,
} from '@app/shared';
import { type ReactNode, useId, useMemo, useState } from 'react';
import { PageHeader } from '@/components/layout/page-header';
import { LogoutButton } from '@/features/auth/logout-button';
import { useDependencies, useSettings, useStorageStatus } from '@/features/dashboard/queries';
import { INPUT_CLASS, QUALITY_LABELS } from '@/features/new-recording/recording-options-fields';
import { ApiError, UnreachableError } from '@/lib/api';
import { SLEEP_PREVENTION_LABELS } from '@/lib/labels';
import {
	commitSettingNumber,
	formatSettingNumber,
	type NumberField,
	numberField,
	settingRange,
	UNIT,
} from './setting-fields';
import { usePendingSettings, useUpdateSetting } from './use-update-setting';

type Save = (patch: UpdateSettingsRequest, label: string) => void;

const DEPENDENCY_STATUS_LABELS = {
	available: '利用できます',
	not_configured: '未設定',
	unavailable: '実行できません',
} as const;

const END_CONDITION_LABELS: Record<EditableSettings['default_end_condition'], string> = {
	stream_end: '配信終了まで',
	manual: '手動で停止',
};

const ADVANCED_FIELDS: NumberField[] = [
	numberField('scheduler_interval', '予約の確認間隔', '秒'),
	numberField('storage_check_interval', '空き容量の確認間隔', '秒'),
	numberField('graceful_stop_timeout', '停止を待つ時間', '秒', 1, '過ぎると強制終了します'),
	numberField('progress_update_interval', '進捗の更新間隔', '秒'),
	numberField('sse_heartbeat_interval', '画面との接続の確認間隔', '秒'),
	numberField('log_retention', 'ログの保存期間', '日'),
	numberField('db_backup_interval', 'データベースのバックアップ間隔', '時間'),
	numberField('db_backup_retention', 'バックアップの保存期間', '日'),
];

function saveErrorMessage(error: unknown, label: string): string {
	if (error instanceof UnreachableError) {
		return `Macに接続できないため、「${label}」は変更されていません。`;
	}
	if (error instanceof ApiError) return `「${label}」を変更できませんでした：${error.message}`;
	return `「${label}」を変更できませんでした。`;
}

function Card({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="space-y-4 rounded-card border p-4">
			<h2 className="font-semibold">{title}</h2>
			{children}
		</section>
	);
}

function Note({ children }: { children: ReactNode }) {
	return <p className="text-muted-foreground text-xs">{children}</p>;
}

function NumberSetting({
	field,
	settings,
	save,
	onInvalid,
}: {
	field: NumberField;
	settings: Settings;
	save: Save;
	onInvalid: (message: string) => void;
}) {
	const id = useId();
	const stored = settings[field.key];
	// 入力中の文字列。null の間は保存値を表示する（失敗して戻ったときも保存値に戻る）
	const [draft, setDraft] = useState<string | null>(null);
	const { min, max } = settingRange(field);

	function commit() {
		if (draft === null) return;
		const result = commitSettingNumber(field, draft, stored);
		setDraft(null);
		if (result.kind === 'invalid') onInvalid(result.message);
		if (result.kind === 'change') save({ [field.key]: result.value }, field.label);
	}

	return (
		<div className="space-y-1">
			<label htmlFor={id} className="block font-medium text-sm">
				{field.label}
			</label>
			<div className="flex items-center gap-2">
				<input
					id={id}
					type="number"
					inputMode="decimal"
					min={min}
					max={max}
					step={field.scale === 1 ? 1 : 'any'}
					value={draft ?? formatSettingNumber(stored, field.scale)}
					onChange={(event) => setDraft(event.target.value)}
					onBlur={commit}
					onKeyDown={(event) => {
						if (event.key === 'Enter') commit();
						if (event.key === 'Escape') setDraft(null);
					}}
					className={`${INPUT_CLASS} max-w-40`}
				/>
				<span className="text-sm">{field.unit}</span>
			</div>
			{field.hint && <Note>{field.hint}</Note>}
		</div>
	);
}

function ToggleSetting({
	label,
	checked,
	onChange,
	hint,
}: {
	label: string;
	checked: boolean;
	onChange: (value: boolean) => void;
	hint?: string;
}) {
	return (
		<div className="space-y-1">
			<label className="flex items-center gap-2 text-sm">
				<input
					type="checkbox"
					checked={checked}
					onChange={(event) => onChange(event.target.checked)}
					className="size-4"
				/>
				{label}
			</label>
			{hint && <Note>{hint}</Note>}
		</div>
	);
}

function SelectSetting<T extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: { value: T; label: string }[];
	onChange: (value: T) => void;
}) {
	const id = useId();
	return (
		<div className="space-y-1">
			<label htmlFor={id} className="block font-medium text-sm">
				{label}
			</label>
			<select
				id={id}
				value={value}
				onChange={(event) => onChange(event.target.value as T)}
				className={`${INPUT_CLASS} max-w-80`}
			>
				{options.map((option) => (
					<option key={option.value} value={option.value}>
						{option.label}
					</option>
				))}
			</select>
		</div>
	);
}

function TimezoneSetting({ value, save }: { value: string; save: Save }) {
	const id = useId();
	const [draft, setDraft] = useState<string | null>(null);
	const zones = useMemo(() => {
		try {
			return Intl.supportedValuesOf('timeZone');
		} catch {
			return [];
		}
	}, []);

	function commit() {
		if (draft === null) return;
		const next = draft.trim();
		setDraft(null);
		if (next !== '' && next !== value) save({ timezone: next }, 'タイムゾーン');
	}

	return (
		<div className="space-y-1">
			<label htmlFor={id} className="block font-medium text-sm">
				タイムゾーン
			</label>
			<input
				id={id}
				list={`${id}-zones`}
				autoComplete="off"
				value={draft ?? value}
				onChange={(event) => setDraft(event.target.value)}
				onBlur={commit}
				onKeyDown={(event) => {
					if (event.key === 'Enter') commit();
					if (event.key === 'Escape') setDraft(null);
				}}
				className={`${INPUT_CLASS} max-w-80`}
			/>
			<datalist id={`${id}-zones`}>
				{zones.map((zone) => (
					<option key={zone} value={zone} />
				))}
			</datalist>
			<Note>IANA のタイムゾーン名（例: Asia/Tokyo）で入力します。</Note>
		</div>
	);
}

function StorageInfo() {
	const storage = useStorageStatus();
	return (
		<div className="space-y-1 text-sm">
			<p className="font-medium">保存先</p>
			<p className="break-all font-mono text-xs">
				{storage.data?.root ?? (storage.isError ? '確認できません' : '…')}
			</p>
			<Note>保存先の許可ルートは、安全のため Mac 上の管理操作でだけ変更できます。</Note>
		</div>
	);
}

function DependencyInfo() {
	const dependencies = useDependencies();
	if (dependencies.isPending) return <p className="text-muted-foreground text-sm">読み込み中…</p>;
	if (dependencies.isError) {
		return <p className="text-muted-foreground text-sm">依存ツールの情報を確認できません。</p>;
	}
	return (
		<ul className="divide-y text-sm">
			{dependencies.data.items.map((item) => (
				<li key={item.name} className="space-y-0.5 py-2">
					<p>
						<span className="font-medium">{item.name}</span>
						<span className="ml-2">{item.version ?? '-'}</span>
						<span
							className={`ml-2 text-xs ${item.status === 'available' ? 'text-muted-foreground' : 'text-destructive'}`}
						>
							{DEPENDENCY_STATUS_LABELS[item.status]}
						</span>
					</p>
					<p className="break-all font-mono text-muted-foreground text-xs">{item.path ?? '-'}</p>
				</li>
			))}
		</ul>
	);
}

function SettingsForm({ saved }: { saved: Settings }) {
	// 失敗は、続く別の変更の成功で消さないよう、閉じるまで残す
	const [errors, setErrors] = useState<string[]>([]);
	const [status, setStatus] = useState<string | null>(null);
	const addError = (text: string) => setErrors((previous) => [...previous, text]);
	const save = useUpdateSetting({
		onSaved: (label) => setStatus(`「${label}」を保存しました。`),
		onFailed: (error, label) => {
			setStatus(null);
			addError(saveErrorMessage(error, label));
		},
	});
	const settings = usePendingSettings(saved);
	const number = (field: NumberField) => (
		<NumberSetting
			key={field.key}
			field={field}
			settings={settings}
			save={save}
			onInvalid={addError}
		/>
	);

	return (
		<div className="max-w-2xl space-y-6">
			<Note>
				録画の既定値は次の録画の入力から使われます。それ以外の項目は、サーバーの再起動後に反映されます。
			</Note>
			<div role="alert" className="space-y-1">
				{errors.map((text, index) => (
					// 同じ文が並ぶことがあるため、表示順を key に含める
					// biome-ignore lint/suspicious/noArrayIndexKey: 追加するだけで並び替えない
					<p key={`${index}-${text}`} className="text-destructive text-sm">
						{text}
					</p>
				))}
				{errors.length > 0 && (
					<button
						type="button"
						onClick={() => setErrors([])}
						className="text-muted-foreground text-xs underline"
					>
						メッセージを閉じる
					</button>
				)}
			</div>
			<p role="status" className="min-h-5 text-muted-foreground text-sm">
				{status}
			</p>

			<Card title="録画の既定値">
				<SelectSetting
					label="デフォルト画質"
					value={settings.default_quality}
					options={RECORDING_QUALITIES.map((value) => ({ value, label: QUALITY_LABELS[value] }))}
					onChange={(value) => save({ default_quality: value }, 'デフォルト画質')}
				/>
				<SelectSetting
					label="終了条件"
					value={settings.default_end_condition}
					options={(['stream_end', 'manual'] as const).map((value) => ({
						value,
						label: END_CONDITION_LABELS[value],
					}))}
					onChange={(value) => save({ default_end_condition: value }, '終了条件')}
				/>
				<ToggleSetting
					label="配信開始時点から録画する"
					checked={settings.default_live_from_start}
					onChange={(value) => save({ default_live_from_start: value }, '配信開始時点から録画する')}
				/>
				<ToggleSetting
					label="配信開始を待つ"
					checked={settings.default_wait_for_live}
					onChange={(value) => save({ default_wait_for_live: value }, '配信開始を待つ')}
				/>
			</Card>

			<Card title="録画の制限">
				{number(numberField('max_concurrent_recordings', '同時録画数', '件'))}
				{number(numberField('max_concurrent_waiting_jobs', '同時に待機できる数', '件'))}
				{number(numberField('max_recording_duration', '最大録画時間', '時間', UNIT.HOUR))}
			</Card>

			<Card title="待機時間">
				{number(
					numberField(
						'max_live_wait',
						'配信開始の最大待機時間',
						'分',
						UNIT.MINUTE,
						'録画ごとに指定しなかったときに使います',
					),
				)}
				{number(
					numberField(
						'missed_schedule_grace',
						'予約の開始遅れの許容時間',
						'分',
						UNIT.MINUTE,
						'過ぎた予約は実行せず「期限超過」にします',
					),
				)}
			</Card>

			<Card title="リトライ">
				{number(numberField('retry_max_attempts', '最大リトライ回数', '回'))}
				{number(numberField('retry_initial_delay', '最初の待ち時間', '秒'))}
				{number(
					numberField(
						'retry_max_delay',
						'最長の待ち時間',
						'秒',
						1,
						'最初の待ち時間より短くはできません',
					),
				)}
			</Card>

			<Card title="保存先と空き容量">
				<StorageInfo />
				{number(
					numberField(
						'minimum_free_disk',
						'最低空き容量',
						'GB',
						UNIT.GB,
						'下回ると新しい録画を始めません',
					),
				)}
				<ToggleSetting
					label="録画ファイルを自動で削除する"
					checked={settings.auto_delete_recordings}
					onChange={(value) =>
						save({ auto_delete_recordings: value }, '録画ファイルを自動で削除する')
					}
				/>
			</Card>

			<Card title="通知">
				<ToggleSetting
					label="Discord に通知する"
					checked={settings.discord_notification}
					onChange={(value) => save({ discord_notification: value }, 'Discord に通知する')}
					hint="Webhook URL は秘密情報のため、Mac 上で設定します（Keychain に保存）。"
				/>
			</Card>

			<Card title="スリープ防止">
				<SelectSetting
					label="電源接続時"
					value={settings.prevent_sleep_on_ac}
					options={SLEEP_PREVENTION_MODES.map((value) => ({
						value,
						label: SLEEP_PREVENTION_LABELS[value] ?? value,
					}))}
					onChange={(value) => save({ prevent_sleep_on_ac: value }, 'スリープ防止（電源接続時）')}
				/>
				<ToggleSetting
					label="バッテリー駆動中もスリープを防ぐ"
					checked={settings.prevent_sleep_on_battery}
					onChange={(value) =>
						save({ prevent_sleep_on_battery: value }, 'スリープ防止（バッテリー駆動中）')
					}
				/>
			</Card>

			<Card title="タイムゾーン">
				<TimezoneSetting value={settings.timezone} save={save} />
			</Card>

			<Card title="認証">
				{number(numberField('session_expiration', 'ログインの有効期間', '日'))}
				<Note>
					パスワードは、安全のため Mac 上で <code>pnpm --filter server admin:set-password</code>{' '}
					を実行して変更します。変更すると、すべての端末でログアウトされます。
				</Note>
			</Card>

			<Card title="APIトークン">
				<Note>APIトークンの発行・失効は準備中です。</Note>
			</Card>

			<Card title="依存ツール">
				<DependencyInfo />
				<ToggleSetting
					label="依存ツールを自動で更新する"
					checked={settings.automatic_dependency_update}
					onChange={(value) =>
						save({ automatic_dependency_update: value }, '依存ツールを自動で更新する')
					}
				/>
			</Card>

			<details className="rounded-card border p-4">
				<summary className="cursor-pointer font-semibold">詳細設定</summary>
				<div className="mt-4 space-y-4">{ADVANCED_FIELDS.map(number)}</div>
			</details>
		</div>
	);
}

/** 設定画面（要件定義 §12.8） */
export function SettingsPage() {
	const settings = useSettings();
	return (
		<section>
			<PageHeader title="設定" />
			{settings.data ? (
				// 取り直しに失敗しても、読み込めている設定は表示し続ける
				<SettingsForm saved={settings.data.settings} />
			) : settings.isError ? (
				<p role="alert" className="text-destructive text-sm">
					設定を読み込めませんでした。接続を確かめてから、もう一度開いてください。
				</p>
			) : (
				<p className="text-muted-foreground text-sm" role="status">
					読み込み中…
				</p>
			)}
			{/* スマートフォンではサイドバーが無いため、設定画面からログアウトする */}
			<LogoutButton className="mt-6 md:hidden" />
		</section>
	);
}

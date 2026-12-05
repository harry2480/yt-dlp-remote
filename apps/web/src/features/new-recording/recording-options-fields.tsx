import { RECORDING_QUALITIES, type RecordingQuality, type Settings } from '@app/shared';
import type { ReactNode } from 'react';
import type { EndType, NewRecordingForm } from './build-request';

/** 録画の条件の入力（新規録画画面と予約の編集で共有する、要件定義 §12.4・§12.5） */

export const QUALITY_LABELS: Record<RecordingQuality, string> = {
	best: '最高画質',
	'2160p': '2160p（4K）',
	'1440p': '1440p',
	'1080p': '1080p',
	'720p': '720p',
	'480p': '480p',
	audio_only: '音声のみ',
};

const END_OPTIONS: { value: EndType; label: string }[] = [
	{ value: 'stream_end', label: '配信終了まで' },
	{ value: 'end_at', label: '終了日時を指定' },
	{ value: 'duration', label: '録画時間を指定' },
	{ value: 'manual', label: '手動で停止' },
];

export const INPUT_CLASS =
	'h-11 w-full rounded-input border bg-background px-3 text-base outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

export function Field({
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

type Update = <K extends keyof NewRecordingForm>(key: K, value: NewRecordingForm[K]) => void;

/** 終了条件・画質・配信開始時点から録画・待機・通知 */
export function RecordingOptionsFields({
	form,
	update,
	settings,
	idPrefix = '',
}: {
	form: NewRecordingForm;
	update: Update;
	settings: Pick<Settings, 'max_live_wait'>;
	/** 同じ画面に複数置くときの id の接頭辞 */
	idPrefix?: string;
}) {
	const waits = form.mode === 'wait' || (form.mode === 'schedule' && form.waitForLive);
	return (
		<>
			<Field label="終了条件" htmlFor={`${idPrefix}endType`}>
				<select
					id={`${idPrefix}endType`}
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
				<Field label="終了日時（日本時間）" htmlFor={`${idPrefix}endAt`}>
					<input
						id={`${idPrefix}endAt`}
						type="datetime-local"
						value={form.endAt}
						onChange={(event) => update('endAt', event.target.value)}
						className={INPUT_CLASS}
					/>
				</Field>
			)}
			{form.endType === 'duration' && (
				<Field label="録画時間（分）" htmlFor={`${idPrefix}durationMinutes`}>
					<input
						id={`${idPrefix}durationMinutes`}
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

			<Field label="画質" htmlFor={`${idPrefix}quality`}>
				<select
					id={`${idPrefix}quality`}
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
				<Field
					label="配信開始を待つ時間（分、空欄なら既定値）"
					htmlFor={`${idPrefix}maxWaitMinutes`}
				>
					<input
						id={`${idPrefix}maxWaitMinutes`}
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
		</>
	);
}

import type { PowerStatusResponse, RecordingResponse } from '@app/shared';
import { CalendarPlus, ChevronRight, CircleAlert, Radio } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Link } from 'react-router';
import { PageHeader } from '@/components/layout/page-header';
import { useRecordingProgress } from '@/features/events/use-server-events';
import {
	confirmStop,
	StopRecordingButton,
	StopRecordingError,
	useStopRecording,
} from '@/features/history/stop-recording';
import { useConnection } from '@/lib/connection';
import { formatDateTime } from '@/lib/format';
import { formatBytes, RECORDING_STATUS_LABELS, SLEEP_PREVENTION_LABELS } from '@/lib/labels';
import { cn } from '@/lib/utils';
import {
	useActiveRecordings,
	useDependencies,
	useNextSchedule,
	useRecentResults,
	useStorageStatus,
	useSystemInfo,
} from './queries';
import { TailscaleCardBody, tailscaleCardNeedsAttention } from './tailscale-status';

/** 失敗として目立たせるステータス */
const FAILED_STATUSES = new Set(['failed', 'interrupted', 'missed']);

/** 見出しと値の組。支援技術で「録画中 2 件」のように見出しと値を結び付けて読めるよう、group にする */
function Card({ title, children, alert }: { title: string; children: ReactNode; alert?: boolean }) {
	const titleId = useId();
	return (
		// biome-ignore lint/a11y/useSemanticElements: 入力欄ではないため、フォームの入力をまとめる fieldset は使わない
		<div
			role="group"
			aria-labelledby={titleId}
			className={cn(
				'rounded-card border bg-card p-4 text-card-foreground',
				alert && 'border-destructive/50 bg-destructive/5',
			)}
		>
			<p id={titleId} className="text-muted-foreground text-xs">
				{title}
			</p>
			<div className="mt-1 font-medium">{children}</div>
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

function Muted({ children }: { children: ReactNode }) {
	return <p className="text-muted-foreground text-sm">{children}</p>;
}

function loadingText(isError: boolean): string {
	return isError ? '確認できません' : '…';
}

function recordingName(recording: RecordingResponse): string {
	return recording.title ?? recording.videoId;
}

function ConnectionCard() {
	const { reachable, lastReachedAt } = useConnection();
	return (
		<Card title="Mac" alert={!reachable}>
			{reachable ? '接続中' : '接続できません'}
			{!reachable && lastReachedAt && (
				<p className="font-normal text-muted-foreground text-xs">
					最終取得 {formatDateTime(lastReachedAt)}
				</p>
			)}
		</Card>
	);
}

function StorageCard() {
	const storage = useStorageStatus();
	if (!storage.data) {
		return <Card title="ディスク空き容量">{loadingText(storage.isError)}</Card>;
	}
	const { freeBytes, canStartRecording, belowMinimum } = storage.data;
	return (
		<Card title="ディスク空き容量" alert={!canStartRecording || belowMinimum}>
			{formatBytes(freeBytes)}
			{!canStartRecording && (
				<p className="font-normal text-destructive text-xs">
					空き容量が足りず、新しい録画を始められません
				</p>
			)}
		</Card>
	);
}

function powerText(power: PowerStatusResponse): string {
	if (power.onBattery === null) return '電源：不明';
	const source = power.onBattery ? 'バッテリー' : 'AC 電源';
	return power.batteryPercent === null
		? `電源：${source}`
		: `電源：${source}（${power.batteryPercent}%）`;
}

function SleepCard() {
	const system = useSystemInfo();
	const power = system.data?.power;
	if (!system.data) return <Card title="スリープ防止">{loadingText(system.isError)}</Card>;
	if (!power) return <Card title="スリープ防止">確認できません</Card>;
	const suspended = power.onBattery === true && !power.preventOnBattery;
	return (
		<Card title="スリープ防止">
			{power.active ? 'スリープを防いでいます' : 'スリープを防いでいません'}
			<p className="font-normal text-muted-foreground text-xs">
				{`設定：${SLEEP_PREVENTION_LABELS[power.mode] ?? power.mode}`}
				{suspended && '（バッテリー駆動中は無効）'}
			</p>
			<p className="font-normal text-muted-foreground text-xs">{powerText(power)}</p>
		</Card>
	);
}

/** Tailscale の接続状態（§11.5）。システム情報と一緒に 30 秒ごとに取り直す */
function TailscaleCard() {
	const system = useSystemInfo();
	if (!system.data) return <Card title="Tailscale">{loadingText(system.isError)}</Card>;
	const { tailscale, publicOriginConfigured } = system.data;
	return (
		<Card title="Tailscale" alert={tailscaleCardNeedsAttention(tailscale, publicOriginConfigured)}>
			<TailscaleCardBody status={tailscale} publicOriginConfigured={publicOriginConfigured} />
		</Card>
	);
}

function DependencyCard() {
	const dependencies = useDependencies();
	if (!dependencies.data) {
		return <Card title="依存ツール">{loadingText(dependencies.isError)}</Card>;
	}
	const problems = dependencies.data.items.filter((item) => item.status !== 'available');
	return (
		<Card title="依存ツール" alert={problems.length > 0}>
			{problems.length === 0 ? (
				'正常'
			) : (
				<ul className="font-normal text-sm">
					{problems.map((item) => (
						<li key={item.name}>
							{item.name}：{item.status === 'not_configured' ? '見つかりません' : '実行できません'}
						</li>
					))}
				</ul>
			)}
		</Card>
	);
}

/** 録画中・待機中の 1 行。名前から録画詳細を開け、止められる録画はその場で停止できる（§12.3） */
export function ActiveRecordingRow({
	recording,
	progress,
}: {
	recording: RecordingResponse;
	progress?: string;
}) {
	const stop = useStopRecording(recording.id);
	return (
		<li className="space-y-1 p-3">
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0 flex-1 space-y-1">
					<Link
						to={`/recordings/${recording.id}`}
						className="inline-flex max-w-full items-start gap-0.5 font-medium text-primary text-sm underline underline-offset-2"
					>
						<span className="min-w-0 break-words">{recordingName(recording)}</span>
						<ChevronRight aria-hidden className="mt-0.5 size-4 shrink-0" />
					</Link>
					{recording.startedAt && (
						<p className="text-muted-foreground text-xs">
							開始 {formatDateTime(new Date(recording.startedAt))}
						</p>
					)}
					{progress && (
						<p className="truncate font-mono text-muted-foreground text-xs">{progress}</p>
					)}
				</div>
				<div className="flex shrink-0 flex-col items-end gap-2">
					<span className="rounded-pill bg-muted px-2 py-0.5 text-xs">
						{RECORDING_STATUS_LABELS[recording.status]}
					</span>
					<StopRecordingButton
						name={recordingName(recording)}
						status={recording.status}
						pending={stop.isPending}
						onStop={() => confirmStop(() => stop.mutate())}
					/>
				</div>
			</div>
			<StopRecordingError status={recording.status} error={stop.error} />
		</li>
	);
}

function ActiveRecordings({ items }: { items: RecordingResponse[] }) {
	const progress = useRecordingProgress();
	if (items.length === 0) return <Muted>録画中・待機中の録画はありません。</Muted>;
	return (
		<ul className="divide-y rounded-card border bg-card">
			{items.map((recording) => (
				<ActiveRecordingRow
					key={recording.id}
					recording={recording}
					progress={progress[recording.id]}
				/>
			))}
		</ul>
	);
}

function RecentResults() {
	const results = useRecentResults();
	if (!results.data)
		return <Muted>{results.isError ? '取得できませんでした。' : '読み込み中…'}</Muted>;
	if (results.data.items.length === 0) return <Muted>まだ録画の結果はありません。</Muted>;
	return (
		<ul className="divide-y rounded-card border bg-card">
			{results.data.items.map((recording) => (
				<li key={recording.id} className="flex items-start justify-between gap-2 p-3">
					<div className="min-w-0">
						<Link
							to={`/recordings/${recording.id}`}
							className="block break-words text-sm hover:underline"
						>
							{recordingName(recording)}
						</Link>
						<p className="text-muted-foreground text-xs">
							{recording.finishedAt ? formatDateTime(new Date(recording.finishedAt)) : '-'}
							{recording.totalFileSize > 0 && ` ・ ${formatBytes(recording.totalFileSize)}`}
						</p>
					</div>
					<span
						className={cn(
							'shrink-0 rounded-pill px-2 py-0.5 text-xs',
							FAILED_STATUSES.has(recording.status)
								? 'bg-destructive/10 text-destructive'
								: 'bg-muted',
						)}
					>
						{RECORDING_STATUS_LABELS[recording.status]}
					</span>
				</li>
			))}
		</ul>
	);
}

/** ダッシュボード（要件定義 §12.3）。録画の状態は SSE で反映する */
export function DashboardPage() {
	const active = useActiveRecordings();
	const nextSchedule = useNextSchedule();
	const items = active.data?.items ?? [];
	const recordingCount = items.filter((item) => item.status === 'recording').length;
	const waitingCount = items.filter((item) => item.status === 'waiting').length;

	return (
		<div>
			<PageHeader title="ホーム" />

			<div className="grid grid-cols-2 gap-2">
				<Link
					to="/recordings/new"
					className="flex items-center justify-center gap-2 rounded-button bg-primary px-4 py-3 font-medium text-primary-foreground text-sm"
				>
					<Radio aria-hidden className="size-4" />
					今すぐ録画
				</Link>
				<Link
					to="/schedules"
					className="flex items-center justify-center gap-2 rounded-button border bg-background px-4 py-3 font-medium text-sm"
				>
					<CalendarPlus aria-hidden className="size-4" />
					予約する
				</Link>
			</div>

			<div className="mt-4 grid grid-cols-2 gap-2 lg:grid-cols-4">
				<ConnectionCard />
				<Card title="録画中">
					{active.data ? `${recordingCount} 件` : loadingText(active.isError)}
				</Card>
				<Card title="配信開始待ち">
					{active.data ? `${waitingCount} 件` : loadingText(active.isError)}
				</Card>
				<Card title="次回の予約">
					{nextSchedule.data ? (
						<span className="text-sm">
							{formatDateTime(new Date(nextSchedule.data.scheduledAt))}
						</span>
					) : nextSchedule.isSuccess ? (
						'なし'
					) : (
						loadingText(nextSchedule.isError)
					)}
				</Card>
				<StorageCard />
				<SleepCard />
				<DependencyCard />
				<TailscaleCard />
			</div>

			<Section title="録画中・待機中">
				{active.isError && !active.data ? (
					<p className="flex items-center gap-1 text-destructive text-sm">
						<CircleAlert aria-hidden className="size-4" />
						取得できませんでした。
					</p>
				) : active.data ? (
					<ActiveRecordings items={items} />
				) : (
					<Muted>読み込み中…</Muted>
				)}
			</Section>

			<Section title="直近の録画結果">
				<RecentResults />
			</Section>
		</div>
	);
}

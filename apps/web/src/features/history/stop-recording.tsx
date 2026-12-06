import type { RecordingStatus } from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { RECORDINGS_KEY } from '@/features/events/event-effects';
import { ApiError, apiSend, UnreachableError } from '@/lib/api';

/**
 * 録画の停止（要件定義 §12.3、§12.6、FR-007）。ホーム・録画詳細・予約画面で共通に使う。
 * 停止を受け付けるのは未終了のうち、停止処理中・ファイル処理中を除いたステータス
 */
const STOPPABLE_STATUSES = new Set<RecordingStatus>([
	'queued',
	'waiting',
	'starting',
	'recording',
	'retrying',
]);

export const STOP_CONFIRM_MESSAGE = '録画を停止しますか？';

/** 停止を送れる状態か */
export function canStopRecording(status: RecordingStatus): boolean {
	return STOPPABLE_STATUSES.has(status);
}

/** 確認を出し、了承されたときだけ停止を送る */
export function confirmStop(
	stop: () => void,
	confirm: (message: string) => boolean = (message) => window.confirm(message),
): void {
	if (confirm(STOP_CONFIRM_MESSAGE)) stop();
}

/** 停止の要求を送る（202 を返す。録画が止まるのを待たない） */
export function sendStopRecording(id: string) {
	return apiSend('POST', `/recordings/${encodeURIComponent(id)}/stop`);
}

function stopErrorMessage(error: unknown): string {
	if (error instanceof UnreachableError) return 'Macに接続できないため、停止できませんでした。';
	if (error instanceof ApiError) return error.message;
	return '停止できませんでした。';
}

/** 録画を停止する。成功したら録画の一覧・件数を取り直す */
export function useStopRecording(id: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => sendStopRecording(id),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY }),
	});
}

/**
 * 一覧の行に置く停止ボタン。止められない状態では出さない。送信中は無効にする。
 * 見た目は「停止」だけにし、読み上げではどの録画を止めるかが分かるよう録画名を含める
 */
export function StopRecordingButton({
	name,
	status,
	pending,
	onStop,
}: {
	name: string;
	status: RecordingStatus;
	pending: boolean;
	onStop: () => void;
}) {
	if (!canStopRecording(status)) return null;
	return (
		<button
			type="button"
			disabled={pending}
			onClick={onStop}
			aria-label={pending ? `${name}を停止中` : `${name}を停止`}
			className="min-h-9 rounded-button border border-destructive/40 bg-background px-3 py-1.5 text-destructive text-sm disabled:opacity-50"
		>
			{pending ? '停止中…' : '停止'}
		</button>
	);
}

/**
 * 停止に失敗した理由。失敗していないとき、または失敗のあと状態が変わって
 * 止められなくなったとき（停止処理中・終了など）は何も出さない
 */
export function StopRecordingError({ status, error }: { status: RecordingStatus; error: unknown }) {
	if (!error || !canStopRecording(status)) return null;
	return (
		<p role="alert" className="text-destructive text-xs">
			{stopErrorMessage(error)}
		</p>
	);
}

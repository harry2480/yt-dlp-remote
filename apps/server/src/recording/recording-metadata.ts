import type { VideoMetadata } from '@app/shared';

/**
 * 録画開始時に取得した動画のメタデータを、録画の行へ反映する内容を決める（要件定義 §8.3、§12.4）。
 * タイトルがすでにある行（チャンネル監視から作った録画など）は上書きしない。
 * タイトルが無い行でも、すでにあるチャンネル名・サムネイルは残す
 */
export function recordingMetadataPatch(
	current: { title: string | null; channelName: string | null; thumbnailUrl: string | null },
	fetched: VideoMetadata | null,
): { title: string; channelName: string | null; thumbnailUrl: string | null } | null {
	if (current.title !== null || !fetched) return null;
	return {
		title: fetched.title,
		channelName: current.channelName ?? fetched.channelName,
		thumbnailUrl: current.thumbnailUrl ?? fetched.thumbnailUrl,
	};
}

/**
 * 処理を上限時間まで待つ。上限を過ぎるか、中断されたら待つのをやめて false を返す。
 * 処理そのものは止めない（取得が後で終われば、その結果は DB にだけ反映される）
 */
export async function settleWithin(
	task: Promise<unknown>,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<boolean> {
	if (signal?.aborted) return false;
	let timer: NodeJS.Timeout | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await Promise.race([
			task.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), timeoutMs);
				onAbort = () => resolve(false);
				signal?.addEventListener('abort', onAbort, { once: true });
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener('abort', onAbort);
	}
}

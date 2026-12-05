import type { ResolveMetadataResponse } from '@app/shared';
import { useQuery } from '@tanstack/react-query';
import { ApiError, apiSend } from '@/lib/api';
import { useDebouncedValue } from './use-debounced-value';

/**
 * URL から動画の情報を表示する（要件定義 §12.4）。
 * 情報を取得できなくても、妥当な URL なら登録はできる。
 */
export function VideoPreview({ url }: { url: string }) {
	const current = url.trim();
	const debounced = useDebouncedValue(current, 500);
	const query = useQuery({
		queryKey: ['metadata', debounced],
		queryFn: () =>
			apiSend<ResolveMetadataResponse>('POST', '/metadata/resolve', { url: debounced }),
		enabled: debounced !== '',
		staleTime: 10 * 60_000,
		retry: false,
	});

	if (current === '') return null;
	// 入力が変わった直後は、前の動画の情報を出さない
	if (current !== debounced || query.isPending) {
		return <p className="text-muted-foreground text-sm">動画を確認しています…</p>;
	}
	if (query.isError) {
		const invalid = query.error instanceof ApiError && query.error.code === 'INVALID_YOUTUBE_URL';
		return (
			<p
				role="alert"
				className={invalid ? 'text-destructive text-sm' : 'text-muted-foreground text-sm'}
			>
				{invalid
					? '対応していない YouTube URL です'
					: '動画を確認できませんでした（登録はできます）'}
			</p>
		);
	}
	const { metadata, videoId } = query.data;
	if (!metadata) {
		return (
			<p className="text-muted-foreground text-sm">
				動画 ID {videoId}：動画の情報を取得できませんでした（登録はできます）
			</p>
		);
	}
	return (
		<div className="flex gap-3 rounded-card border bg-card p-3">
			<img
				src={metadata.thumbnailUrl}
				alt=""
				referrerPolicy="no-referrer"
				className="aspect-video w-32 shrink-0 rounded-md bg-muted object-cover"
			/>
			<div className="min-w-0">
				<p className="break-words font-medium text-sm">{metadata.title}</p>
				{metadata.channelName && (
					<p className="text-muted-foreground text-xs">{metadata.channelName}</p>
				)}
			</div>
		</div>
	);
}

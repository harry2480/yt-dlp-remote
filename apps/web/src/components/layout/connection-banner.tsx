import { useQueryClient } from '@tanstack/react-query';
import { WifiOff } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { useConnection } from '@/lib/connection';
import { formatDateTime } from '@/lib/format';

/** 接続できない間、サーバーへ届くかを確かめる間隔 */
const RECHECK_INTERVAL_MS = 15_000;

/**
 * Mac に接続できないときの表示（要件定義 §12.9）。
 * 表示中の情報はキャッシュであることを、最終取得日時とあわせて示す。
 */
export function ConnectionBanner() {
	const { reachable, lastReachedAt } = useConnection();
	const queryClient = useQueryClient();
	const [checking, setChecking] = useState(false);

	const recheck = useCallback(async () => {
		setChecking(true);
		try {
			await apiFetch('/health');
			// 届いたら、画面の情報を取り直す
			await queryClient.invalidateQueries();
		} catch {
			// 接続できないままなら表示を続ける
		} finally {
			setChecking(false);
		}
	}, [queryClient]);

	useEffect(() => {
		if (reachable) return;
		const timer = setInterval(() => void recheck(), RECHECK_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [reachable, recheck]);

	if (reachable) return null;
	return (
		<div
			role="alert"
			className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm"
		>
			<WifiOff aria-hidden className="size-4 shrink-0 text-destructive" />
			<div className="flex-1">
				<p className="font-medium">Macに接続できません</p>
				<p className="text-muted-foreground text-xs">
					{lastReachedAt
						? `表示中の情報は ${formatDateTime(lastReachedAt)} 時点のものです`
						: 'まだ情報を取得できていません'}
				</p>
			</div>
			<button
				type="button"
				onClick={() => void recheck()}
				disabled={checking}
				className="rounded-md border bg-background px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50"
			>
				{checking ? '確認中…' : '再接続'}
			</button>
		</div>
	);
}

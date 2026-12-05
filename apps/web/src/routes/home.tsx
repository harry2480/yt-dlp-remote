import { useQuery } from '@tanstack/react-query';
import { PageHeader } from '@/components/layout/page-header';
import { apiFetch } from '@/lib/api';

export function HomePage() {
	const health = useQuery({
		queryKey: ['health'],
		queryFn: () => apiFetch<{ status: string }>('/health'),
	});
	return (
		<section>
			<PageHeader title="ホーム" />
			<p className="text-muted-foreground text-sm">
				録画中・待機中の録画と予約を表示します（#44）。
			</p>
			<p className="mt-4 text-sm" role="status">
				サーバー：
				{health.isPending ? '確認中…' : health.isSuccess ? '接続しています' : '接続できません'}
			</p>
		</section>
	);
}

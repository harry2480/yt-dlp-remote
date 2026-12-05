import { PageHeader } from '@/components/layout/page-header';

export function NewRecordingPage() {
	return (
		<section>
			<PageHeader title="新規録画" />
			<p className="text-muted-foreground text-sm">
				録画する配信の URL と条件を入力します（#45）。
			</p>
		</section>
	);
}

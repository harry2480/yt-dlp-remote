import { Link } from 'react-router';
import { PageHeader } from '@/components/layout/page-header';

export function NotFoundPage() {
	return (
		<section>
			<PageHeader title="ページが見つかりません" />
			<Link to="/" className="text-primary text-sm underline">
				ホームへ戻る
			</Link>
		</section>
	);
}

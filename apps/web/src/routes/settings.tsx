import { PageHeader } from '@/components/layout/page-header';
import { LogoutButton } from '@/features/auth/logout-button';

export function SettingsPage() {
	return (
		<section>
			<PageHeader title="設定" />
			<p className="text-muted-foreground text-sm">設定を表示・変更します（#48）。</p>
			{/* スマートフォンではサイドバーが無いため、設定画面からログアウトする */}
			<LogoutButton className="mt-6 md:hidden" />
		</section>
	);
}

import { NavLink, Outlet } from 'react-router';
import { LogoutButton } from '@/features/auth/logout-button';
import { useServerEvents } from '@/features/events/use-server-events';
import { cn } from '@/lib/utils';
import { ConnectionBanner } from './connection-banner';
import { NAV_ITEMS } from './nav-items';

/**
 * 画面の枠（要件定義 §12.1、§12.2）。
 * スマートフォンでは画面下のボトムナビ、PC（md 以上）では左のサイドバーを表示する。
 */
export function AppLayout() {
	// ログイン後の画面でだけ SSE を購読する
	useServerEvents();
	return (
		<div className="min-h-dvh bg-background text-foreground md:flex">
			<aside className="hidden w-56 shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground md:flex">
				<div className="px-4 py-5 font-bold">YouTube Live Recorder</div>
				<nav aria-label="メインメニュー">
					<ul className="space-y-1 px-2">
						{NAV_ITEMS.map((item) => (
							<li key={item.to}>
								<NavLink
									to={item.to}
									end={item.to === '/'}
									className={({ isActive }) =>
										cn(
											'flex items-center gap-3 rounded-md px-3 py-2 text-sm',
											isActive
												? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
												: 'hover:bg-sidebar-accent/60',
										)
									}
								>
									<item.icon aria-hidden className="size-4" />
									{item.label}
								</NavLink>
							</li>
						))}
					</ul>
				</nav>
				<LogoutButton className="mt-auto px-2 py-4" />
			</aside>

			{/* ボトムナビに隠れないよう、スマートフォンでは下に余白を取る */}
			<main className="flex-1 px-4 pt-4 pb-[calc(4.5rem+env(safe-area-inset-bottom))] md:px-8 md:pb-8">
				<ConnectionBanner />
				<Outlet />
			</main>

			<nav
				aria-label="メインメニュー"
				className="fixed inset-x-0 bottom-0 border-t bg-background pb-[env(safe-area-inset-bottom)] md:hidden"
			>
				<ul className="grid grid-cols-4">
					{NAV_ITEMS.map((item) => (
						<li key={item.to}>
							<NavLink
								to={item.to}
								end={item.to === '/'}
								className={({ isActive }) =>
									cn(
										'flex h-14 flex-col items-center justify-center gap-1 text-xs',
										isActive ? 'font-medium text-primary' : 'text-muted-foreground',
									)
								}
							>
								<item.icon aria-hidden className="size-5" />
								{item.label}
							</NavLink>
						</li>
					))}
				</ul>
			</nav>
		</div>
	);
}

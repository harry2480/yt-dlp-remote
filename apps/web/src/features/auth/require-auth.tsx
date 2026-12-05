import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { ConnectionBanner } from '@/components/layout/connection-banner';
import { UnreachableError } from '@/lib/api';
import { loginPath } from './next-path';
import { useSession } from './session';

/** ログインが必要な画面の入口。未ログインならログイン画面へ移り、ログイン後に元の画面へ戻す */
export function RequireAuth({ children }: { children: ReactNode }) {
	const session = useSession();
	const location = useLocation();

	if (session.data === null) {
		return (
			<Navigate to={loginPath(`${location.pathname}${location.search}${location.hash}`)} replace />
		);
	}
	if (session.data) return children;
	if (session.isError) {
		// ログイン状態を確かめられない（Mac に接続できないなど）。ログイン画面へは移さない
		return (
			<main className="mx-auto max-w-md px-4 pt-8">
				<ConnectionBanner />
				{!(session.error instanceof UnreachableError) && (
					<p className="text-sm" role="alert">
						ログイン状態を確認できませんでした。時間をおいて再度お試しください。
					</p>
				)}
			</main>
		);
	}
	return (
		<p className="p-8 text-center text-muted-foreground text-sm" role="status">
			読み込み中…
		</p>
	);
}

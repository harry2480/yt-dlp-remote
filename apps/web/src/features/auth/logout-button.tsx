import { useMutation, useQueryClient } from '@tanstack/react-query';
import { LogOut } from 'lucide-react';
import { UnreachableError } from '@/lib/api';
import { logout } from './session';

/** ログアウト。サーバーでセッションを失効できたときだけ、ログイン画面へ移る */
export function LogoutButton({ className }: { className?: string }) {
	const queryClient = useQueryClient();
	const mutation = useMutation({ mutationFn: () => logout(queryClient) });
	return (
		<div className={className}>
			<button
				type="button"
				onClick={() => mutation.mutate()}
				disabled={mutation.isPending}
				className="flex items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-accent disabled:opacity-50"
			>
				<LogOut aria-hidden className="size-4" />
				{mutation.isPending ? 'ログアウト中…' : 'ログアウト'}
			</button>
			{mutation.isError && (
				<p role="alert" className="px-3 text-destructive text-xs">
					{mutation.error instanceof UnreachableError
						? 'Macに接続できないため、ログアウトできませんでした'
						: 'ログアウトできませんでした'}
				</p>
			)}
		</div>
	);
}

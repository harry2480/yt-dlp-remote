import type { ReactNode } from 'react';
import { ApiError, UnreachableError } from '@/lib/api';
import { cn } from '@/lib/utils';

/** チャンネル画面の操作の失敗を表示する文にする */
export function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) return 'Macに接続できないため、操作できませんでした。';
	if (error instanceof ApiError) return error.message;
	return '操作できませんでした。';
}

export function SmallButton({
	children,
	onClick,
	destructive,
	disabled,
}: {
	children: ReactNode;
	onClick: () => void;
	destructive?: boolean;
	disabled?: boolean;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			className={cn(
				'rounded-md border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50',
				destructive && 'border-destructive/40 text-destructive',
			)}
		>
			{children}
		</button>
	);
}

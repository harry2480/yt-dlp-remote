import type {
	IssueRecoveryCodeRequest,
	IssueRecoveryCodeResponse,
	RecoveryCodeStatusResponse,
} from '@app/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import { PasswordInput } from '@/features/auth/password-input';
import { ApiError, apiFetch, apiSend, UnreachableError } from '@/lib/api';
import { formatDateTime } from '@/lib/format';

const RECOVERY_CODE_KEY = ['auth', 'recovery-code'] as const;

function issueRecoveryCode(request: IssueRecoveryCodeRequest) {
	return apiSend<IssueRecoveryCodeResponse>('POST', '/auth/recovery-code', request);
}

function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) {
		return 'Macに接続できないため、復旧コードは発行されていません。';
	}
	if (error instanceof ApiError) return error.message;
	return '復旧コードを発行できませんでした。';
}

/**
 * パスワードを忘れたときの復旧コードの発行（要件定義 §15.2）。
 * 平文のコードは発行直後のこの画面でだけ表示し、画面の状態にしか持たない
 */
export function RecoveryCodeSection() {
	const id = useId();
	const queryClient = useQueryClient();
	const status = useQuery({
		queryKey: RECOVERY_CODE_KEY,
		queryFn: () => apiFetch<RecoveryCodeStatusResponse>('/auth/recovery-code'),
	});
	const [currentPassword, setCurrentPassword] = useState('');
	const [copied, setCopied] = useState(false);
	const mutation = useMutation({
		mutationFn: issueRecoveryCode,
		onSuccess: (result) => {
			setCurrentPassword('');
			setCopied(false);
			queryClient.setQueryData<RecoveryCodeStatusResponse>(RECOVERY_CODE_KEY, {
				issuedAt: result.issuedAt,
			});
		},
	});

	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (currentPassword === '' || mutation.isPending) return;
		mutation.mutate({ currentPassword });
	}

	async function copy(code: string) {
		try {
			await navigator.clipboard.writeText(code);
			setCopied(true);
		} catch {
			setCopied(false);
		}
	}

	const issuedAt = status.data?.issuedAt ?? null;
	const errorId = `${id}-error`;

	return (
		<div className="space-y-3">
			<h3 className="font-medium text-sm">復旧コード</h3>
			<p className="text-muted-foreground text-xs">
				パスワードを忘れたときは、ログイン画面の「パスワードを忘れた場合」から、復旧コードを使って再設定できます。
				{status.isSuccess &&
					(issuedAt === null
						? ' まだ発行していません。'
						: ` ${formatDateTime(new Date(issuedAt))} に発行済みです。発行し直すと前のコードは使えなくなります。`)}
			</p>
			{mutation.data && (
				<div role="status" className="space-y-2 rounded-md border border-primary p-3">
					<p className="text-sm">
						復旧コードです。<strong>この画面を離れると二度と表示されません。</strong>
						パスワード管理アプリなど、安全な場所に保存してください。
					</p>
					<p className="select-all break-all font-mono text-lg tracking-wider">
						{mutation.data.code}
					</p>
					<button
						type="button"
						onClick={() => copy(mutation.data.code)}
						className="h-9 rounded-md border px-3 text-sm hover:bg-muted"
					>
						{copied ? 'コピーしました' : 'コピー'}
					</button>
				</div>
			)}
			<form onSubmit={onSubmit} className="space-y-3" aria-label="復旧コードの発行" noValidate>
				<div className="space-y-1">
					<label htmlFor={`${id}-current`} className="block font-medium text-sm">
						現在のパスワード
					</label>
					<PasswordInput
						id={`${id}-current`}
						autoComplete="current-password"
						value={currentPassword}
						onChange={(event) => setCurrentPassword(event.target.value)}
						aria-describedby={mutation.isError ? errorId : undefined}
					/>
				</div>
				{mutation.isError && (
					<p id={errorId} role="alert" className="text-destructive text-sm">
						{errorMessage(mutation.error)}
					</p>
				)}
				<button
					type="submit"
					disabled={currentPassword === '' || mutation.isPending}
					className="h-11 w-full rounded-md border font-medium text-sm hover:bg-muted disabled:opacity-50"
				>
					{mutation.isPending
						? '発行中…'
						: issuedAt === null
							? '復旧コードを発行'
							: '復旧コードを発行し直す'}
				</button>
			</form>
		</div>
	);
}

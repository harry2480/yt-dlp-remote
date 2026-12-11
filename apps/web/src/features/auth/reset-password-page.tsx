import type { ResetPasswordRequest } from '@app/shared';
import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { ConnectionBanner } from '@/components/layout/connection-banner';
import { ApiError, apiSend, UnreachableError } from '@/lib/api';
import { PasswordInput } from './password-input';

function resetPassword(request: ResetPasswordRequest): Promise<void> {
	return apiSend<void>('POST', '/auth/reset-password', request);
}

function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) return 'Macに接続できません。接続を確かめてください。';
	// コードの誤り・パスワードの長さ・試行回数の上限は、サーバーのメッセージをそのまま出す
	if (error instanceof ApiError) return error.message;
	return 'パスワードを再設定できませんでした。';
}

/** 復旧コードでのパスワードの再設定（要件定義 §15.2）。ログインせずに開ける */
export function ResetPasswordPage() {
	const [recoveryCode, setRecoveryCode] = useState('');
	const [newPassword, setNewPassword] = useState('');
	const [confirmation, setConfirmation] = useState('');
	const [mismatch, setMismatch] = useState(false);
	const mutation = useMutation({
		mutationFn: resetPassword,
		onSuccess: () => {
			setRecoveryCode('');
			setNewPassword('');
			setConfirmation('');
		},
	});

	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (mutation.isPending) return;
		if (newPassword !== confirmation) {
			setMismatch(true);
			return;
		}
		setMismatch(false);
		mutation.mutate({ recoveryCode, newPassword });
	}

	const canSubmit =
		recoveryCode !== '' && newPassword !== '' && confirmation !== '' && !mutation.isPending;
	const hasError = mismatch || mutation.isError;

	return (
		<main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-4">
			<h1 className="mb-2 text-center font-bold text-xl">パスワードの再設定</h1>
			<ConnectionBanner />
			{mutation.isSuccess ? (
				<div className="space-y-4">
					<p role="status" className="text-sm">
						パスワードを再設定しました。新しいパスワードでログインしてください。使った復旧コードは使えなくなったので、ログイン後に設定画面で発行し直してください。
					</p>
					<Link
						to="/login"
						className="flex h-11 w-full items-center justify-center rounded-md bg-primary font-medium text-primary-foreground text-sm hover:bg-primary/90"
					>
						ログイン画面へ
					</Link>
				</div>
			) : (
				<>
					<p className="mb-6 text-muted-foreground text-sm">
						設定画面で発行した復旧コードと、新しいパスワードを入力してください。すべての端末がログアウトされます。
					</p>
					<form onSubmit={onSubmit} className="space-y-4" noValidate>
						<div className="space-y-2">
							<label htmlFor="recovery-code" className="block font-medium text-sm">
								復旧コード
							</label>
							<input
								id="recovery-code"
								autoComplete="off"
								autoCapitalize="characters"
								autoCorrect="off"
								spellCheck={false}
								placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
								value={recoveryCode}
								onChange={(event) => setRecoveryCode(event.target.value)}
								className="h-11 w-full rounded-md border bg-background px-3 font-mono text-base outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
							/>
						</div>
						<div className="space-y-2">
							<label htmlFor="new-password" className="block font-medium text-sm">
								新しいパスワード（12〜256 文字）
							</label>
							<PasswordInput
								id="new-password"
								autoComplete="new-password"
								value={newPassword}
								onChange={(event) => setNewPassword(event.target.value)}
								aria-describedby={hasError ? 'reset-error' : undefined}
							/>
						</div>
						<div className="space-y-2">
							<label htmlFor="new-password-confirm" className="block font-medium text-sm">
								新しいパスワード（確認）
							</label>
							<PasswordInput
								id="new-password-confirm"
								autoComplete="new-password"
								value={confirmation}
								onChange={(event) => setConfirmation(event.target.value)}
								aria-invalid={mismatch}
								aria-describedby={hasError ? 'reset-error' : undefined}
							/>
						</div>
						{hasError && (
							<p id="reset-error" role="alert" className="text-destructive text-sm">
								{mismatch
									? '新しいパスワードと確認の入力が一致しません。'
									: errorMessage(mutation.error)}
							</p>
						)}
						<button
							type="submit"
							disabled={!canSubmit}
							className="h-11 w-full rounded-md bg-primary font-medium text-primary-foreground text-sm hover:bg-primary/90 disabled:opacity-50"
						>
							{mutation.isPending ? '再設定中…' : 'パスワードを再設定'}
						</button>
					</form>
					<p className="mt-6 text-muted-foreground text-xs">
						復旧コードも無くした場合は、Mac 上で{' '}
						<code>pnpm --filter server admin:set-password</code> を実行して再設定してください。
					</p>
					<Link to="/login" className="mt-4 text-center text-sm underline">
						ログイン画面へ戻る
					</Link>
				</>
			)}
		</main>
	);
}

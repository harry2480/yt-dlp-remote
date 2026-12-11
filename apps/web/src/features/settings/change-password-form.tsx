import type { ChangePasswordRequest } from '@app/shared';
import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import { PasswordInput } from '@/features/auth/password-input';
import { ApiError, apiSend, UnreachableError } from '@/lib/api';

function changePassword(request: ChangePasswordRequest): Promise<void> {
	return apiSend<void>('POST', '/auth/password', request);
}

function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) {
		return 'Macに接続できないため、パスワードは変更されていません。';
	}
	// 現在のパスワードの誤り・長さ・試行回数の上限は、サーバーのメッセージをそのまま出す
	if (error instanceof ApiError) return error.message;
	return 'パスワードを変更できませんでした。';
}

/** ログイン中のパスワードの変更（要件定義 §15.2） */
export function ChangePasswordForm() {
	const id = useId();
	const [currentPassword, setCurrentPassword] = useState('');
	const [newPassword, setNewPassword] = useState('');
	const [confirmation, setConfirmation] = useState('');
	const [mismatch, setMismatch] = useState(false);
	const mutation = useMutation({
		mutationFn: changePassword,
		onSuccess: () => {
			setCurrentPassword('');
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
		mutation.mutate({ currentPassword, newPassword });
	}

	const canSubmit =
		currentPassword !== '' && newPassword !== '' && confirmation !== '' && !mutation.isPending;
	const errorId = `${id}-error`;
	const hasError = mismatch || mutation.isError;

	return (
		<form onSubmit={onSubmit} className="space-y-3" aria-label="パスワードの変更" noValidate>
			<div className="space-y-1">
				<label htmlFor={`${id}-current`} className="block font-medium text-sm">
					現在のパスワード
				</label>
				<PasswordInput
					id={`${id}-current`}
					autoComplete="current-password"
					value={currentPassword}
					onChange={(event) => setCurrentPassword(event.target.value)}
				/>
			</div>
			<div className="space-y-1">
				<label htmlFor={`${id}-new`} className="block font-medium text-sm">
					新しいパスワード（12〜256 文字）
				</label>
				<PasswordInput
					id={`${id}-new`}
					autoComplete="new-password"
					value={newPassword}
					onChange={(event) => setNewPassword(event.target.value)}
					aria-describedby={hasError ? errorId : undefined}
				/>
			</div>
			<div className="space-y-1">
				<label htmlFor={`${id}-confirm`} className="block font-medium text-sm">
					新しいパスワード（確認）
				</label>
				<PasswordInput
					id={`${id}-confirm`}
					autoComplete="new-password"
					value={confirmation}
					onChange={(event) => setConfirmation(event.target.value)}
					aria-invalid={mismatch}
					aria-describedby={hasError ? errorId : undefined}
				/>
			</div>
			{hasError && (
				<p id={errorId} role="alert" className="text-destructive text-sm">
					{mismatch ? '新しいパスワードと確認の入力が一致しません。' : errorMessage(mutation.error)}
				</p>
			)}
			{mutation.isSuccess && (
				<p role="status" className="text-sm">
					パスワードを変更しました。ほかの端末はログアウトされました。
				</p>
			)}
			<button
				type="submit"
				disabled={!canSubmit}
				className="h-11 w-full rounded-md bg-primary font-medium text-primary-foreground text-sm hover:bg-primary/90 disabled:opacity-50"
			>
				{mutation.isPending ? '変更中…' : 'パスワードを変更'}
			</button>
		</form>
	);
}

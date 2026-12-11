import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { ConnectionBanner } from '@/components/layout/connection-banner';
import { ApiError, UnreachableError } from '@/lib/api';
import { safeNextPath } from './next-path';
import { PasswordInput } from './password-input';
import { login, SESSION_QUERY_KEY, useSession } from './session';

function errorMessage(error: unknown): string {
	if (error instanceof UnreachableError) return 'Macに接続できません。接続を確かめてください。';
	// サーバーのメッセージ（パスワードの誤り・試行回数の上限・未設定）をそのまま表示する
	if (error instanceof ApiError) return error.message;
	return 'ログインできませんでした。';
}

/** ログイン画面（要件定義 §15.2） */
export function LoginPage() {
	const [params] = useSearchParams();
	const next = safeNextPath(params.get('next'));
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const session = useSession();
	const [password, setPassword] = useState('');
	const mutation = useMutation({
		mutationFn: login,
		onSuccess: (result) => {
			setPassword('');
			queryClient.setQueryData(SESSION_QUERY_KEY, result);
			navigate(next, { replace: true });
		},
	});

	if (session.data) return <Navigate to={next} replace />;

	function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (password === '' || mutation.isPending) return;
		mutation.mutate(password);
	}

	return (
		<main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center px-4">
			<h1 className="mb-6 text-center font-bold text-xl">YouTube Live Recorder</h1>
			<ConnectionBanner />
			<form onSubmit={onSubmit} className="space-y-4" noValidate>
				<div className="space-y-2">
					<label htmlFor="password" className="block font-medium text-sm">
						パスワード
					</label>
					<PasswordInput
						id="password"
						autoComplete="current-password"
						required
						value={password}
						onChange={(event) => setPassword(event.target.value)}
						aria-invalid={mutation.isError}
						aria-describedby={mutation.isError ? 'login-error' : undefined}
					/>
				</div>
				{mutation.isError && (
					<p id="login-error" role="alert" className="text-destructive text-sm">
						{errorMessage(mutation.error)}
					</p>
				)}
				<button
					type="submit"
					disabled={password === '' || mutation.isPending}
					className="h-11 w-full rounded-md bg-primary font-medium text-primary-foreground text-sm hover:bg-primary/90 disabled:opacity-50"
				>
					{mutation.isPending ? 'ログイン中…' : 'ログイン'}
				</button>
			</form>
			<p className="mt-6 text-muted-foreground text-xs">
				パスワードを忘れた場合は、Mac 上で <code>pnpm --filter server admin:set-password</code>{' '}
				を実行して再設定してください。
			</p>
		</main>
	);
}

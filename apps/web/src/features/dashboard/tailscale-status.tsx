import type { TailscaleStatusResponse } from '@app/shared';

/**
 * Tailscale の状態（要件定義 §11.5・§15.1・§22.3）。ログイン後の画面だけに出す。
 * Serve の設定コマンドは案内として表示し、画面やサーバーからは実行しない。
 */

const STATE_LABELS: Record<TailscaleStatusResponse['state'], string> = {
	connected: '接続中',
	disconnected: '接続していません',
	unknown: '不明',
};

const SERVE_LABELS: Record<TailscaleStatusResponse['serve'], string> = {
	configured: '設定済み',
	not_configured: '未設定',
	unknown: '不明',
};

/** 注意が必要か（未接続・不明、Serve が未設定、Funnel が有効） */
export function tailscaleNeedsAttention(status: TailscaleStatusResponse): boolean {
	return status.state !== 'connected' || status.serve !== 'configured' || status.funnel !== 'off';
}

function stateText(status: TailscaleStatusResponse): string {
	if (status.state === 'unknown' && !status.cliFound) return '不明（CLI が見つかりません）';
	if (status.state === 'disconnected' && status.backendState) {
		return `${STATE_LABELS.disconnected}（${status.backendState}）`;
	}
	return STATE_LABELS[status.state];
}

export function TailscaleStatus({ status }: { status: TailscaleStatusResponse }) {
	return (
		<>
			{stateText(status)}
			<p className="font-normal text-muted-foreground text-xs">
				{`Serve：${SERVE_LABELS[status.serve]}`}
			</p>
			{status.funnel === 'on' ? (
				<p className="font-normal text-destructive text-xs">
					Funnel が有効です（インターネットに公開されています）。Mac で無効にしてください
				</p>
			) : (
				<p className="font-normal text-muted-foreground text-xs">
					{status.funnel === 'off' ? 'Funnel：使っていません' : 'Funnel：不明'}
				</p>
			)}
			{status.serve !== 'configured' && (
				<p className="font-normal text-muted-foreground text-xs">
					Mac の端末で <code className="break-all font-mono">{status.serveCommand}</code>{' '}
					を実行してください（自動では実行しません）
				</p>
			)}
			{status.dnsName && (
				<p className="break-all font-normal text-muted-foreground text-xs">
					{`https://${status.dnsName}`}
				</p>
			)}
		</>
	);
}

/** カードに注意を出すか。公開オリジンが未設定なら、Tailscale の状態を確認できなくても出す */
export function tailscaleCardNeedsAttention(
	status: TailscaleStatusResponse | null,
	publicOriginConfigured: boolean,
): boolean {
	return !publicOriginConfigured || (status !== null && tailscaleNeedsAttention(status));
}

/**
 * ダッシュボードの Tailscale のカードの中身。公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）の警告は、
 * Tailscale の状態を確認できたかに関係なく出す（§15.4）
 */
export function TailscaleCardBody({
	status,
	publicOriginConfigured,
}: {
	status: TailscaleStatusResponse | null;
	publicOriginConfigured: boolean;
}) {
	return (
		<>
			{status ? <TailscaleStatus status={status} /> : '確認できません'}
			{!publicOriginConfigured && (
				<p className="font-normal text-destructive text-xs">
					公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）が未設定です。Mac
					で設定してサーバーを再起動してください
				</p>
			)}
		</>
	);
}

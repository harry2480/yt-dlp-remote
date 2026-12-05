import type { DependenciesResponse, DependencyStatusResponse } from '@app/shared';
import { useDependencies, useRecheckDependencies } from '@/features/dashboard/queries';

/**
 * 依存ツール情報（要件定義 §12.8、§22.5）。
 * バージョン・実行ファイルのパス・実行できるかを表示し、更新の方法を案内する。
 * 更新は画面からは実行しない。録画中は更新しないよう案内する
 */

const STATUS_LABELS: Record<DependencyStatusResponse['status'], string> = {
	available: '実行できます',
	not_configured: '見つかりません',
	unavailable: '実行できません',
};

const NAME_LABELS: Record<DependencyStatusResponse['name'], string> = {
	'yt-dlp': 'yt-dlp',
	ffmpeg: 'FFmpeg',
	ffprobe: 'FFprobe',
};

function updateGuide(item: DependencyStatusResponse): string {
	if (item.updateCommand) return 'Homebrew で更新します。Mac の端末で次を実行してください。';
	if (item.managedBy === 'other') {
		return item.name === 'yt-dlp'
			? 'Homebrew 以外で入れたものです。入れた方法（配布元の手順）で更新してください。'
			: 'Homebrew 以外で入れたものです。入れた方法で更新してください。';
	}
	if (item.path && !item.path.startsWith('/')) {
		return '設定のパスが絶対パスではありません。環境変数で絶対パスを指定してください。';
	}
	return item.name === 'ffprobe'
		? 'Homebrew で FFmpeg を入れると使えます（brew install ffmpeg）。'
		: `Homebrew で入れてください（brew install ${item.name}）。`;
}

function formatTime(iso: string | null): string {
	if (!iso) return '-';
	return new Intl.DateTimeFormat('ja-JP', {
		timeZone: 'Asia/Tokyo',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
	}).format(new Date(iso));
}

/** 表示だけの部分（テストしやすいよう、データ取得と分ける） */
export function DependencyList({ data }: { data: DependenciesResponse }) {
	return (
		<div className="space-y-2">
			{!data.updateAllowed && (
				<p
					role="alert"
					className="rounded-md border border-destructive px-3 py-2 text-destructive text-sm"
				>
					録画中（待機・起動中を含む）です。録画が終わるまで依存ツールを更新しないでください。動いている録画が失敗することがあります。
				</p>
			)}
			<ul className="divide-y text-sm">
				{data.items.map((item) => (
					<li key={item.name} className="space-y-1 py-2">
						<p>
							<span className="font-medium">{NAME_LABELS[item.name]}</span>
							<span className="ml-2">{item.version ?? '-'}</span>
							<span
								className={`ml-2 text-xs ${item.status === 'available' ? 'text-muted-foreground' : 'text-destructive'}`}
							>
								{STATUS_LABELS[item.status]}
							</span>
						</p>
						<p className="break-all font-mono text-muted-foreground text-xs">{item.path ?? '-'}</p>
						{data.updateAllowed && (
							<div className="text-muted-foreground text-xs">
								<p>{updateGuide(item)}</p>
								{item.updateCommand && (
									<code className="mt-0.5 inline-block rounded bg-muted px-1.5 py-0.5 font-mono">
										{item.updateCommand}
									</code>
								)}
							</div>
						)}
					</li>
				))}
			</ul>
			<p className="text-muted-foreground text-xs">
				確認した時刻: {formatTime(data.checkedAt)}。yt-dlp は YouTube
				の仕様変更で動かなくなることがあります。録画に失敗するときは、まず更新してください。
			</p>
		</div>
	);
}

export function DependencyInfo() {
	const dependencies = useDependencies();
	const recheck = useRecheckDependencies();
	if (dependencies.isPending) return <p className="text-muted-foreground text-sm">読み込み中…</p>;
	if (dependencies.isError) {
		return <p className="text-muted-foreground text-sm">依存ツールの情報を確認できません。</p>;
	}
	return (
		<div className="space-y-2">
			<DependencyList data={dependencies.data} />
			<button
				type="button"
				className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
				disabled={recheck.isPending}
				onClick={() => recheck.mutate()}
			>
				{recheck.isPending ? '確認中…' : '実行できるか確かめ直す'}
			</button>
			{recheck.isError && (
				<p role="alert" className="text-destructive text-sm">
					確認できませんでした。時間をおいて試してください。
				</p>
			)}
		</div>
	);
}

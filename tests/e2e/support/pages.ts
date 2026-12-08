import type { Page } from '@playwright/test';
import { expect, watchUrl } from './fixtures';

/** 画面の操作をまとめたもの。ロケーターはロール・ラベル・表示文字列で選ぶ（.claude/commands/e2e.md） */

/** ボトムナビ（スマートフォンの画面下のメニュー）から画面を移る */
export async function openFromMenu(page: Page, label: string): Promise<void> {
	await page
		.getByRole('navigation', { name: 'メインメニュー' })
		.getByRole('link', { name: label, exact: true })
		.click();
}

/** ホームの「録画中・待機中」の一覧で、指定した動画の行 */
export function activeRecordingRow(page: Page, videoId: string) {
	return page
		.getByRole('region', { name: '録画中・待機中' })
		.getByRole('listitem')
		.filter({ hasText: videoId });
}

/** ホームの「直近の録画結果」の一覧で、指定した動画の行 */
/** 予約画面の「配信開始を待っている録画」の行（§12.5） */
export function waitingRecordingRow(page: Page, videoId: string) {
	return page
		.getByRole('region', { name: '配信開始を待っている録画' })
		.getByRole('listitem')
		.filter({ hasText: videoId });
}

export function recentResultRow(page: Page, videoId: string) {
	return page
		.getByRole('region', { name: '直近の録画結果' })
		.getByRole('listitem')
		.filter({ hasText: videoId });
}

/** ホームの状態カード（録画中・配信開始待ち・ディスク空き容量など） */
export function dashboardCard(page: Page, title: string) {
	return page.getByRole('group', { name: title, exact: true });
}

/** 新規録画画面で、即時録画か配信開始待機の録画を登録する */
export async function submitRecording(
	page: Page,
	videoId: string,
	mode: '即時録画' | '配信開始待機',
): Promise<void> {
	await page.getByLabel('YouTube の URL').fill(watchUrl(videoId));
	// 動画情報は取得できない応答に差し替えている（support/fixtures.ts）。それでも登録はできる
	await expect(
		page.getByText(`動画 ID ${videoId}：動画の情報を取得できませんでした`),
	).toBeVisible();
	await page.getByRole('radio', { name: new RegExp(`^${mode}`) }).check();
	await page.getByRole('button', { name: '録画する' }).click();
	await expect(page.getByRole('status').filter({ hasText: '録画を受け付けました' })).toBeVisible();
}

/** 日時を datetime-local の値（Asia/Tokyo）にする */
export function toTokyoLocal(date: Date): string {
	return new Date(date.getTime() + 9 * 60 * 60_000).toISOString().slice(0, 16);
}

/** 画面の日時表示（例: 2026/12/05 21:30:00）。datetime-local の値から作る */
export function displayDateTime(tokyoLocal: string): string {
	return `${tokyoLocal.replaceAll('-', '/').replace('T', ' ')}:00`;
}

/** 予約画面の「予約を追加」から予約録画を登録する */
export async function submitSchedule(
	page: Page,
	videoId: string,
	scheduledAt: string,
): Promise<void> {
	await openFromMenu(page, '予約');
	await page.getByRole('link', { name: '予約を追加' }).click();
	await expect(page.getByRole('radio', { name: /^予約録画/ })).toBeChecked();
	await page.getByLabel('YouTube の URL').fill(watchUrl(videoId));
	await page.getByLabel('開始日時（日本時間）').fill(scheduledAt);
	await page.getByRole('checkbox', { name: '開始日時に配信が始まっていなければ待つ' }).check();
	await page.getByRole('button', { name: '予約する' }).click();
	await expect(
		page
			.getByRole('status')
			.filter({ hasText: `予約を登録しました：${displayDateTime(scheduledAt)}` }),
	).toBeVisible();
}

/** 予約画面の一覧で、指定した動画の予約の行 */
export function scheduleRow(page: Page, videoId: string) {
	return page.getByRole('listitem').filter({ hasText: videoId });
}

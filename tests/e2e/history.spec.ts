import { expect, test, uniqueVideoId } from './support/fixtures';
import { openFromMenu, submitRecording } from './support/pages';

/** 録画履歴の確認（要件定義 §12.7、§24.3、FR-011） */
test.describe('履歴', () => {
	test('終わった録画を履歴で絞り込み、詳細でファイルを確認する', async ({ loggedInPage: page }) => {
		const videoId = uniqueVideoId('normal');
		const otherVideoId = uniqueVideoId('normal');

		for (const id of [videoId, otherVideoId]) {
			await page.goto('/recordings/new');
			await submitRecording(page, id, '即時録画');
		}

		await openFromMenu(page, '履歴');
		await expect(page.getByRole('heading', { name: '履歴', level: 1 })).toBeVisible();
		await page.getByLabel('状態').selectOption({ label: '正常完了' });
		const entry = page.getByRole('link', { name: new RegExp(videoId) });
		await expect(entry).toContainText('正常完了');
		await expect(page.getByRole('link', { name: new RegExp(otherVideoId) })).toBeVisible();

		// 失敗の絞り込みには出てこない
		await page.getByLabel('状態').selectOption({ label: '失敗（失敗・中断・期限超過）' });
		await expect(entry).toHaveCount(0);
		await page.getByLabel('状態').selectOption({ label: 'すべて' });

		await entry.click();
		await expect(page.getByRole('heading', { name: '録画の詳細', level: 1 })).toBeVisible();
		await expect(page.getByText(videoId, { exact: true })).toBeVisible();
		await expect(page.getByText('正常完了', { exact: true })).toBeVisible();
		await expect(page.getByRole('definition').filter({ hasText: /^配信終了$/ })).toBeVisible();

		const files = page.getByRole('region', { name: 'ファイル' }).getByRole('listitem');
		await expect(files).toHaveCount(1);
		await expect(files).toContainText(`${videoId}`);
		await expect(files).toContainText('保存先：recordings');
		await expect(files.getByText('あり', { exact: true })).toBeVisible();

		// 一覧へ戻ると、もう一つの録画も残っている
		await page.goBack();
		await expect(page.getByRole('link', { name: new RegExp(otherVideoId) })).toContainText(
			'正常完了',
		);
	});
});

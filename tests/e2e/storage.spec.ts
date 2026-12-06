import { RECORDINGS_DIR } from './support/environment';
import { expect, test } from './support/fixtures';
import { dashboardCard, openFromMenu } from './support/pages';

/** ストレージ容量の確認（要件定義 §12.3、§12.8、§24.3） */
test.describe('ストレージ', () => {
	test('ホームで空き容量を、設定と新規録画で保存先を確認できる', async ({ loggedInPage: page }) => {
		const storage = dashboardCard(page, 'ディスク空き容量');
		await expect(storage).toContainText(/\d+(\.\d)? (KB|MB|GB|TB)/);
		await expect(storage).not.toContainText('新しい録画を始められません');

		await openFromMenu(page, '設定');
		await expect(page.getByRole('heading', { name: '保存先と空き容量' })).toBeVisible();
		await expect(page.getByText(RECORDINGS_DIR, { exact: true })).toBeVisible();
		await expect(page.getByLabel('最低空き容量')).toHaveValue('10');

		await page.goto('/recordings/new');
		await expect(page.getByLabel('保存先')).toHaveValue(RECORDINGS_DIR);
	});
});

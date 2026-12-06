import { expect, test, uniqueVideoId, watchUrl } from './support/fixtures';
import { dashboardCard, openFromMenu } from './support/pages';

/** オフライン状態の表示（要件定義 §12.9、§24.3） */
test.describe('オフライン', () => {
	test('Mac に接続できない間は警告を出し、送信しなかったことを伝え、再接続で消える', async ({
		loggedInPage: page,
		context,
	}) => {
		await expect(dashboardCard(page, 'Mac')).toContainText('接続中');

		await context.setOffline(true);
		await openFromMenu(page, '履歴');
		const banner = page.getByRole('alert').filter({ hasText: 'Macに接続できません' });
		await expect(banner).toBeVisible();
		// 表示中の情報がいつの時点のものかを示す
		await expect(banner).toContainText(/表示中の情報は \d{4}\/\d{2}\/\d{2} .+ 時点のものです/);

		await openFromMenu(page, 'ホーム');
		await expect(dashboardCard(page, 'Mac')).toContainText('接続できません');

		// 接続できない間の登録は、登録されていないことを伝える
		await page.getByRole('link', { name: '今すぐ録画' }).click();
		await page.getByLabel('YouTube の URL').fill(watchUrl(uniqueVideoId('normal')));
		await page.getByRole('radio', { name: /^即時録画/ }).check();
		await page.getByRole('button', { name: '録画する' }).click();
		await expect(
			page.getByRole('alert').filter({ hasText: 'Macに接続できないため、登録されていません' }),
		).toBeVisible();

		await context.setOffline(false);
		await banner.getByRole('button', { name: '再接続' }).click();
		await expect(banner).toBeHidden();
		await openFromMenu(page, 'ホーム');
		await expect(dashboardCard(page, 'Mac')).toContainText('接続中');
	});
});

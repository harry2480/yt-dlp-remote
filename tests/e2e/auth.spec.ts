import { ADMIN_PASSWORD } from './support/environment';
import { expect, login, test } from './support/fixtures';

/** ログイン・ログアウト（要件定義 §15.2、§24.3） */
test.describe('ログイン・ログアウト', () => {
	test('未ログインではログイン画面へ移り、誤ったパスワードでは入れない', async ({ page }) => {
		await page.goto('/history');
		await expect(page).toHaveURL(/\/login\?next=%2Fhistory$/);

		await page.getByLabel('パスワード', { exact: true }).fill('wrong-password-for-e2e');
		await page.getByRole('button', { name: 'ログイン' }).click();
		await expect(page.getByRole('alert')).toBeVisible();
		await expect(page).toHaveURL(/\/login/);
	});

	test('ログインすると元の画面へ戻り、ログアウトすると画面を開けなくなる', async ({ page }) => {
		await login(page);
		await expect(page.getByRole('navigation', { name: 'メインメニュー' })).toBeVisible();

		// スマートフォンではボトムナビの「設定」からログアウトする
		await page
			.getByRole('navigation', { name: 'メインメニュー' })
			.getByRole('link', { name: '設定' })
			.click();
		await expect(page.getByRole('heading', { name: '設定', level: 1 })).toBeVisible();
		await page.getByRole('button', { name: 'ログアウト' }).click();
		await expect(page.getByRole('button', { name: 'ログイン' })).toBeVisible();

		// セッションは失効しており、再読み込みしてもログイン画面のまま
		await page.goto('/settings');
		await expect(page).toHaveURL(/\/login\?next=%2Fsettings$/);
		await expect(page.getByLabel('パスワード', { exact: true })).toBeVisible();
	});

	test('パスワードの入力中に、表示と非表示を切り替えられる', async ({ page }) => {
		await page.goto('/login');
		const input = page.getByLabel('パスワード', { exact: true });
		const toggle = page.getByRole('button', { name: 'パスワードを表示' });
		await input.fill('visible-check');
		await expect(input).toHaveAttribute('type', 'password');
		await toggle.click();
		await expect(input).toHaveAttribute('type', 'text');
		await expect(toggle).toHaveAttribute('aria-pressed', 'true');
		await toggle.click();
		await expect(input).toHaveAttribute('type', 'password');
	});

	test('設定画面からパスワードを変更でき、変更した端末はログインしたまま', async ({ page }) => {
		const newPassword = 'e2e-changed-admin-password';
		await login(page);

		async function change(current: string, next: string) {
			await page.goto('/settings');
			const form = page.getByRole('form', { name: 'パスワードの変更' });
			await form.getByLabel('現在のパスワード', { exact: true }).fill(current);
			await form.getByLabel('新しいパスワード（12〜256 文字）', { exact: true }).fill(next);
			await form.getByLabel('新しいパスワード（確認）', { exact: true }).fill(next);
			await form.getByRole('button', { name: 'パスワードを変更' }).click();
			await expect(form.getByRole('status')).toHaveText(/パスワードを変更しました/);
		}

		await change(ADMIN_PASSWORD, newPassword);
		// 変更した端末はログインしたまま
		await page.reload();
		await expect(page.getByRole('heading', { name: '設定', level: 1 })).toBeVisible();

		// ほかのテストに影響しないよう、元のパスワードに戻す
		await change(newPassword, ADMIN_PASSWORD);
	});

	test('設定画面で発行した復旧コードで、ログイン画面からパスワードを再設定できる', async ({
		page,
	}) => {
		const newPassword = 'e2e-recovered-admin-password';
		await login(page);
		await page.goto('/settings');
		const issueForm = page.getByRole('form', { name: '復旧コードの発行' });
		await issueForm.getByLabel('現在のパスワード', { exact: true }).fill(ADMIN_PASSWORD);
		await issueForm.getByRole('button', { name: '復旧コードを発行' }).click();
		const shown = page.getByText(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}$/);
		await expect(shown).toBeVisible();
		const code = (await shown.textContent()) ?? '';

		// ログアウトしてから、ログイン画面の「パスワードを忘れた場合」で再設定する
		await page.getByRole('button', { name: 'ログアウト' }).click();
		await page.getByRole('link', { name: 'パスワードを忘れた場合' }).click();
		await expect(page.getByRole('heading', { name: 'パスワードの再設定' })).toBeVisible();
		await page.getByLabel('復旧コード', { exact: true }).fill(code);
		await page.getByLabel('新しいパスワード（12〜256 文字）', { exact: true }).fill(newPassword);
		await page.getByLabel('新しいパスワード（確認）', { exact: true }).fill(newPassword);
		await page.getByRole('button', { name: 'パスワードを再設定' }).click();
		await expect(page.getByRole('status')).toHaveText(/パスワードを再設定しました/);

		await page.getByRole('link', { name: 'ログイン画面へ' }).click();
		await page.getByLabel('パスワード', { exact: true }).fill(newPassword);
		await page.getByRole('button', { name: 'ログイン' }).click();
		await expect(page.getByRole('heading', { name: 'ホーム', level: 1 })).toBeVisible();

		// ほかのテストに影響しないよう、元のパスワードに戻す
		await page.goto('/settings');
		const form = page.getByRole('form', { name: 'パスワードの変更' });
		await form.getByLabel('現在のパスワード', { exact: true }).fill(newPassword);
		await form.getByLabel('新しいパスワード（12〜256 文字）', { exact: true }).fill(ADMIN_PASSWORD);
		await form.getByLabel('新しいパスワード（確認）', { exact: true }).fill(ADMIN_PASSWORD);
		await form.getByRole('button', { name: 'パスワードを変更' }).click();
		await expect(form.getByRole('status')).toHaveText(/パスワードを変更しました/);
	});
});

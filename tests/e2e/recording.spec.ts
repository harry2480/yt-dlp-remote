import { expect, test, uniqueVideoId } from './support/fixtures';
import {
	activeRecordingRow,
	dashboardCard,
	openFromMenu,
	recentResultRow,
	submitRecording,
} from './support/pages';

/** 即時録画・配信開始待機・録画停止・複数同時録画（要件定義 §24.3、FR-001〜FR-003、FR-009） */
test.describe('録画', () => {
	test('ホームから即時録画を始め、録画の詳細から停止する', async ({ loggedInPage: page }) => {
		const videoId = uniqueVideoId('long');

		await page.getByRole('link', { name: '今すぐ録画' }).click();
		await expect(page.getByRole('heading', { name: '新規録画', level: 1 })).toBeVisible();
		await submitRecording(page, videoId, '即時録画');

		await page.getByRole('status').getByRole('link', { name: 'ホーム' }).click();
		const row = activeRecordingRow(page, videoId);
		await expect(row).toContainText('録画中');
		// 模擬録画エンジンの進捗が SSE で届く
		await expect(row.getByText(/[KM]i?B\/s/)).toBeVisible();

		await row.getByRole('link', { name: videoId }).click();
		await expect(page.getByRole('heading', { name: '録画の詳細', level: 1 })).toBeVisible();
		page.once('dialog', (dialog) => dialog.accept());
		await page.getByRole('button', { name: '録画を停止' }).click();

		await expect(page.getByText('正常完了', { exact: true })).toBeVisible();
		await expect(page.getByRole('button', { name: '録画を停止' })).toHaveCount(0);
		await expect(page.getByRole('definition').filter({ hasText: /^手動で停止$/ })).toBeVisible();

		await page.getByRole('link', { name: 'ホーム', exact: true }).first().click();
		await expect(activeRecordingRow(page, videoId)).toHaveCount(0);
		await expect(recentResultRow(page, videoId)).toContainText('正常完了');
	});

	test('ホームの録画中の一覧から録画を停止する', async ({ loggedInPage: page }) => {
		const videoId = uniqueVideoId('long');

		await page.goto('/recordings/new');
		await submitRecording(page, videoId, '即時録画');

		await page.goto('/');
		const row = activeRecordingRow(page, videoId);
		await expect(row).toContainText('録画中');
		// 見た目は「停止」。読み上げでは録画名（動画情報を取れないため動画 ID）を含む
		const stopButton = row.getByRole('button', { name: `${videoId}を停止`, exact: true });
		await expect(stopButton).toHaveText('停止');

		let stopSent = false;
		page.on('request', (request) => {
			if (request.method() === 'POST' && request.url().endsWith('/stop')) stopSent = true;
		});

		// 確認を断ったら停止を送らない
		page.once('dialog', (dialog) => dialog.dismiss());
		await stopButton.click();
		await expect(stopButton).toBeEnabled();
		await expect(row).toContainText('録画中');
		expect(stopSent).toBe(false);

		const dialogMessage = new Promise<string>((resolve) => {
			page.once('dialog', async (dialog) => {
				await dialog.accept();
				resolve(dialog.message());
			});
		});
		await stopButton.click();
		expect(await dialogMessage).toBe('録画を停止しますか？');
		await expect.poll(() => stopSent).toBe(true);

		await expect(activeRecordingRow(page, videoId)).toHaveCount(0, { timeout: 20_000 });
		await expect(recentResultRow(page, videoId)).toContainText('正常完了');
		await expect(dashboardCard(page, '録画中')).toContainText('0 件');
	});

	test('配信開始を待ってから録画を始める', async ({ loggedInPage: page }) => {
		const videoId = uniqueVideoId('delayedStart');

		await page.goto('/recordings/new');
		await submitRecording(page, videoId, '配信開始待機');

		await page.goto('/');
		const row = activeRecordingRow(page, videoId);
		await expect(row).toContainText('配信開始待ち');
		await expect(dashboardCard(page, '配信開始待ち')).toContainText('1 件');

		// 予約画面にも、配信の開始を待っている録画として出る（§12.5）
		await openFromMenu(page, '予約');
		const waitingList = page
			.getByRole('heading', { name: '配信開始を待っている録画' })
			.locator('xpath=following-sibling::*[1]');
		const waitingRow = waitingList.getByRole('listitem').filter({ hasText: videoId });
		await expect(waitingRow).toContainText('配信開始待ち');
		await expect(waitingRow.getByRole('link', { name: videoId })).toBeVisible();
		await expect(waitingRow.getByRole('button', { name: `${videoId}を停止` })).toBeVisible();

		// 模擬の配信が始まると録画に移り、予約画面の待機の一覧から消える
		await expect(waitingRow).toHaveCount(0, { timeout: 35_000 });
		await openFromMenu(page, 'ホーム');
		await expect(row).toContainText('録画中');
		await expect(dashboardCard(page, '配信開始待ち')).toContainText('0 件');
		await expect(dashboardCard(page, '録画中')).toContainText('1 件');
	});

	test('複数の配信を同時に録画できる', async ({ loggedInPage: page }) => {
		const videoIds = [uniqueVideoId('long'), uniqueVideoId('long'), uniqueVideoId('long')];

		for (const videoId of videoIds) {
			await page.goto('/recordings/new');
			await submitRecording(page, videoId, '即時録画');
		}

		await page.goto('/');
		for (const videoId of videoIds) {
			await expect(activeRecordingRow(page, videoId)).toContainText('録画中');
		}
		await expect(dashboardCard(page, '録画中')).toContainText(`${videoIds.length} 件`);
	});
});

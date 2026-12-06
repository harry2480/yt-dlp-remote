import { expect, test, uniqueVideoId } from './support/fixtures';
import {
	activeRecordingRow,
	displayDateTime,
	openFromMenu,
	scheduleRow,
	submitSchedule,
	toTokyoLocal,
} from './support/pages';

/** 時間指定録画・予約の変更・予約の取消（要件定義 §24.3、FR-004、FR-010） */
test.describe('予約', () => {
	/** 明日の指定した時刻（Asia/Tokyo）の datetime-local の値 */
	function tomorrowAt(time: string): string {
		const date = toTokyoLocal(new Date(Date.now() + 24 * 60 * 60_000)).slice(0, 10);
		return `${date}T${time}`;
	}

	test('時間指定録画は開始日時に配信開始を待ってから録画する', async ({ loggedInPage: page }) => {
		// 開始日時は分単位でしか指定できないため、少なくとも 10 秒後の次の分ちょうどにする
		const startAt = new Date(Math.ceil((Date.now() + 10_000) / 60_000) * 60_000);
		const waitMs = startAt.getTime() - Date.now();
		test.setTimeout(waitMs + 60_000);
		const videoId = uniqueVideoId('delayedStart');
		const scheduledAt = toTokyoLocal(startAt);

		await submitSchedule(page, videoId, scheduledAt);
		await page.getByRole('link', { name: '予約の一覧' }).click();
		const row = scheduleRow(page, videoId);
		await expect(row).toContainText(displayDateTime(scheduledAt));
		await expect(row).toContainText('予約中');
		await expect(row).toContainText('配信開始を待つ');

		// 開始日時になるとサーバーの予約実行で録画が始まり、配信開始を待ってから録画に移る
		await openFromMenu(page, 'ホーム');
		const active = activeRecordingRow(page, videoId);
		await expect(active).toContainText('配信開始待ち', { timeout: waitMs + 10_000 });
		await expect(active).toContainText('録画中', { timeout: 20_000 });

		await openFromMenu(page, '予約');
		await expect(row).toContainText('実行済み');
		await expect(row).toContainText('録画：録画中');
	});

	test('登録した予約の開始日時・画質・終了条件を変更する', async ({ loggedInPage: page }) => {
		const videoId = uniqueVideoId('normal');
		const scheduledAt = tomorrowAt('21:00');
		const changedAt = tomorrowAt('22:30');

		await submitSchedule(page, videoId, scheduledAt);
		await openFromMenu(page, '予約');
		const row = scheduleRow(page, videoId);
		await expect(row).toContainText(displayDateTime(scheduledAt));
		await expect(row).toContainText('1080p ・ 配信終了まで');

		await row.getByRole('button', { name: '編集' }).click();
		await row.getByLabel('開始日時（日本時間）').fill(changedAt);
		await row.getByLabel('画質').selectOption({ label: '720p' });
		await row.getByLabel('終了条件').selectOption({ label: '録画時間を指定' });
		await row.getByLabel('録画時間（分）').fill('30');
		await row.getByRole('button', { name: '保存' }).click();

		await expect(row.getByRole('button', { name: '保存' })).toHaveCount(0);
		await expect(row).toContainText(displayDateTime(changedAt));
		await expect(row).toContainText('720p ・ 30 分間');
		await expect(row).toContainText('予約中');

		// 再読み込みしても変更が残っている（サーバーに保存されている）
		await page.reload();
		await expect(row).toContainText(displayDateTime(changedAt));
		await expect(row).toContainText('720p ・ 30 分間');
	});

	test('登録した予約を取り消す', async ({ loggedInPage: page }) => {
		const videoId = uniqueVideoId('normal');
		const scheduledAt = tomorrowAt('20:00');

		await submitSchedule(page, videoId, scheduledAt);
		await openFromMenu(page, '予約');
		const row = scheduleRow(page, videoId);
		await expect(row).toContainText('予約中');

		page.once('dialog', (dialog) => dialog.accept());
		await row.getByRole('button', { name: '取消' }).click();

		// 取り消した予約は「終わった予約」に移り、編集・取消はできなくなる
		await expect(row.getByRole('button', { name: '取消' })).toHaveCount(0);
		await expect(row.getByRole('button', { name: '編集' })).toHaveCount(0);
		await expect(row).toContainText('取消');
		await page.reload();
		await expect(row).toContainText('取消');
		await expect(row.getByRole('button', { name: '編集' })).toHaveCount(0);
	});
});

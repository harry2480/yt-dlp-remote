import { randomBytes } from 'node:crypto';
import { test as base, expect, type Page } from '@playwright/test';
import { ADMIN_PASSWORD, BASE_URL } from './environment';

/**
 * E2E の共通の準備（docs/testing.md §5.2）。
 * - 画面から外部（YouTube のサムネイルなど）への通信は止める。実 YouTube へは接続しない
 * - 動画情報の取得（POST /metadata/resolve）は、サーバーが YouTube の oEmbed を呼ぶため、ブラウザ側で
 *   「情報を取得できなかった」応答に差し替える（登録はできる。要件定義 §12.4）
 * - loggedInPage はログインした状態で始め、終わったら残った録画を止める（同時実行数の上限を次のテストへ持ち越さない）
 */

const APP_ORIGIN = new URL(BASE_URL).origin;

/** 終わっていない録画のステータス（packages/shared の ACTIVE_RECORDING_STATUSES と同じ） */
const ACTIVE_STATUSES = [
	'queued',
	'waiting',
	'starting',
	'recording',
	'retrying',
	'stopping',
	'processing',
];

/** 模擬録画エンジンの動作（tests/e2e/support/mock-tool.mjs）。動画 ID の先頭 1 文字で選ぶ */
const SCENARIO_PREFIX = {
	/** 止められるまで録画を続ける */
	long: 'L',
	/** 配信開始を 20 秒待ってから、止められるまで録画を続ける */
	delayedStart: 'W',
	/** すぐに録画を終えて正常終了する */
	normal: 'N',
} as const;

/** テストごとに一意な動画 ID（11 文字）。先頭の 1 文字で模擬録画エンジンの動作を選ぶ */
export function uniqueVideoId(scenario: keyof typeof SCENARIO_PREFIX): string {
	const random = randomBytes(8).toString('base64url').slice(0, 10);
	return `${SCENARIO_PREFIX[scenario]}${random}`;
}

export function watchUrl(videoId: string): string {
	return `https://www.youtube.com/watch?v=${videoId}`;
}

export async function login(page: Page): Promise<void> {
	await page.goto('/login');
	await page.getByLabel('パスワード', { exact: true }).fill(ADMIN_PASSWORD);
	await page.getByRole('button', { name: 'ログイン' }).click();
	await expect(page.getByRole('heading', { name: 'ホーム', level: 1 })).toBeVisible();
}

/** 画面と同じオリジンから API を呼び、終わっていない録画をすべて止めて、止まるまで待つ */
async function stopActiveRecordings(page: Page): Promise<void> {
	if (!page.url().startsWith(APP_ORIGIN)) await page.goto('/');
	const listActive = () =>
		page.evaluate(async (statuses) => {
			const res = await fetch(`/api/v1/recordings?status=${statuses.join(',')}&limit=100`);
			// 取得に失敗したのを「0 件」と見なすと、録画を残したまま次のテストへ進んでしまう
			if (!res.ok) throw new Error(`録画の一覧を取得できませんでした（${res.status}）`);
			const body = (await res.json()) as { items: { id: string; status: string }[] };
			return body.items;
		}, ACTIVE_STATUSES);
	const stoppable = (await listActive()).filter(
		(item) => item.status !== 'stopping' && item.status !== 'processing',
	);
	await page.evaluate(
		async (ids) => {
			for (const id of ids) {
				const res = await fetch(`/api/v1/recordings/${id}/stop`, { method: 'POST' });
				// 409 は一覧を取ってから止めるまでの間に録画が終わった場合。止める必要が無いため受け入れる
				if (!res.ok && res.status !== 409) {
					throw new Error(`録画 ${id} を停止できませんでした（${res.status}）`);
				}
			}
		},
		stoppable.map((item) => item.id),
	);
	await expect.poll(async () => (await listActive()).length, { timeout: 20_000 }).toBe(0);
}

export const test = base.extend<{ loggedInPage: Page }>({
	context: async ({ context }, use) => {
		await context.route(
			(url) => url.origin !== APP_ORIGIN,
			(route) => route.abort('blockedbyclient'),
		);
		await context.route('**/api/v1/metadata/resolve', async (route) => {
			const { url } = route.request().postDataJSON() as { url: string };
			const videoId = new URL(url).searchParams.get('v');
			await route.fulfill({ json: { videoId, url: watchUrl(videoId ?? ''), metadata: null } });
		});
		await use(context);
	},
	loggedInPage: async ({ page }, use) => {
		await login(page);
		await use(page);
		await stopActiveRecordings(page);
	},
});

export { expect };

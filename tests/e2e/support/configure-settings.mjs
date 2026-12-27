// E2E 用の一時 DB に設定を書き込む（docs/testing.md §5.2）。start-server.mjs がサーバーの起動前に、
// apps/server を作業ディレクトリにして `node --import tsx` で呼ぶ。本番と同じ設定サービス（updateSettings）で書き、
// 起動時と同じ readSettings で読み直して、範囲外として既定値に戻されないことを確かめる。
//   - minimum_free_disk: 手元や CI の空き容量が少なくても録画を始められるよう、設定できる最小値（1GB）にする
// DB の場所は LIVEKEEPER_DATA_DIR（本番と同じ解決方法）。
const server = new URL('../../../apps/server/src/', import.meta.url);
const { resolveAppPaths } = await import(new URL('config/paths.ts', server).href);
const { openPrivateDatabase } = await import(new URL('database/private-files.ts', server).href);
const { readSettings, updateSettings } = await import(
	new URL('services/settings-service.ts', server).href
);

const E2E_SETTINGS = { minimum_free_disk: 1024 ** 3 };

const handle = openPrivateDatabase(resolveAppPaths());
try {
	const { db } = handle;
	const result = updateSettings({ db }, E2E_SETTINGS, readSettings({ db }));
	if (!result.ok) throw new Error(`設定を書き込めませんでした: ${result.error}`);
	const saved = readSettings({
		db,
		onInvalid: (key) => {
			throw new Error(`設定 ${key} の値が範囲外です`);
		},
	});
	for (const [key, value] of Object.entries(E2E_SETTINGS)) {
		if (saved[key] !== value) throw new Error(`設定 ${key} を書き込めませんでした`);
	}
} finally {
	handle.close();
}

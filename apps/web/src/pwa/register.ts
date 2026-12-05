/**
 * Service Worker の登録（要件定義 §13.1）。本番のビルドだけで登録する
 * （開発サーバーでは Vite の更新の仕組みと混ざらないようにする）
 */
export function registerServiceWorker(): void {
	if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
	window.addEventListener('load', () => {
		// 登録できなくても画面は使えるので、失敗は無視する
		navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
	});
}

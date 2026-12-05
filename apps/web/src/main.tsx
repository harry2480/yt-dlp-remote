import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
import { watchColorScheme } from './lib/color-scheme';
import { registerServiceWorker } from './pwa/register';
import './styles/globals.css';

const root = document.getElementById('root');
if (!root) {
	throw new Error('#root が見つかりません');
}

// 描画の前にテーマを決め、ライト表示が一瞬出るのを防ぐ
watchColorScheme();

createRoot(root).render(
	<StrictMode>
		<App />
	</StrictMode>,
);

registerServiceWorker();

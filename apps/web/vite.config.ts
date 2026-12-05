/// <reference types="vitest/config" />
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// 本番では Vite の出力を Hono が同一オリジンで配信する（docs/architecture.md §1）。
// 開発時は API を Hono（127.0.0.1:3000）へ転送する。
/** ビルドごとに変わる値。Service Worker のキャッシュの版にする（デプロイのたびに古いキャッシュを消す） */
const BUILD_ID = Date.now().toString(36);

/**
 * sw.js は classic の Service Worker として登録するため、import を含んではならない。
 * 画面と共通のモジュールが別のチャンクに切り出されたら、ビルドを失敗させる
 */
function standaloneServiceWorker(): Plugin {
	return {
		name: 'standalone-service-worker',
		generateBundle(_options, bundle) {
			const sw = bundle['sw.js'];
			if (sw?.type === 'chunk' && (sw.imports.length > 0 || sw.dynamicImports.length > 0)) {
				this.error(
					'sw.js が他のチャンクを import しています。Service Worker は単独のファイルにしてください',
				);
			}
		},
	};
}

export default defineConfig({
	plugins: [react(), tailwindcss(), standaloneServiceWorker()],
	define: {
		__BUILD_ID__: JSON.stringify(BUILD_ID),
	},
	resolve: {
		alias: {
			'@': path.resolve(import.meta.dirname, './src'),
		},
	},
	build: {
		rollupOptions: {
			// Service Worker は画面とは別の入口にし、スコープがサイト全体になるよう /sw.js に出力する
			input: {
				index: path.resolve(import.meta.dirname, 'index.html'),
				sw: path.resolve(import.meta.dirname, 'src/pwa/sw.ts'),
			},
			output: {
				entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js'),
			},
		},
	},
	server: {
		host: '127.0.0.1',
		proxy: {
			'/api': 'http://127.0.0.1:3000',
		},
	},
	test: {
		include: ['src/**/*.test.{ts,tsx}'],
		passWithNoTests: true,
	},
});

/// <reference types="vitest/config" />
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 本番では Vite の出力を Hono が同一オリジンで配信する（docs/architecture.md §1）。
// 開発時は API を Hono（127.0.0.1:3000）へ転送する。
export default defineConfig({
	plugins: [react(), tailwindcss()],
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

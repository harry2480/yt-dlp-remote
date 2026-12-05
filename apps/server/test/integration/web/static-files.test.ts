import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../../src/app';
import { createLogger } from '../../../src/logging/logger';
import { createMemoryStream } from '../../../src/logging/test-stream';
import { createTempDatabase } from '../../helpers/temp-database';

describe('Web UI の静的ファイル配信', () => {
	let t: ReturnType<typeof createTempDatabase>;
	let webRoot: string;
	const log = createMemoryStream();
	const logger = createLogger({ destination: log.stream });

	beforeEach(() => {
		t = createTempDatabase();
		webRoot = path.join(t.dir, 'web');
		mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
		writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><div id="root"></div>');
		writeFileSync(path.join(webRoot, 'assets', 'index-abc123.js'), 'console.log(1)');
		writeFileSync(path.join(webRoot, 'favicon.svg'), '<svg></svg>');
		writeFileSync(path.join(t.dir, 'secret.txt'), 'secret');
	});

	afterEach(() => {
		t.dispose();
	});

	function setup(withWeb = true) {
		return createApp({ db: t.db, logger, webRoot: withWeb ? webRoot : undefined });
	}

	it('トップと SPA のパスに index.html を返す（キャッシュさせない）', async () => {
		const app = setup();
		for (const url of ['/', '/history', '/schedules/abc', '/settings?tab=1']) {
			const res = await app.request(url);
			expect(res.status, url).toBe(200);
			expect(res.headers.get('Content-Type')).toContain('text/html');
			expect(res.headers.get('Cache-Control')).toBe('no-cache');
			expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
			expect(await res.text()).toContain('id="root"');
		}
	});

	it('ハッシュ付きのアセットは長くキャッシュさせ、正しい Content-Type で返す', async () => {
		const res = await setup().request('/assets/index-abc123.js');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toContain('text/javascript');
		expect(res.headers.get('Cache-Control')).toContain('immutable');
		const icon = await setup().request('/favicon.svg');
		expect(icon.headers.get('Content-Type')).toBe('image/svg+xml');
		expect(icon.headers.get('Cache-Control')).toBe('no-cache');
	});

	it('存在しないファイルは index.html ではなく 404 を返す', async () => {
		const res = await setup().request('/assets/missing.js');
		expect(res.status).toBe(404);
	});

	it('API のパスは画面の HTML を返さず、認証を求める', async () => {
		const app = setup();
		const unknown = await app.request('/api/v1/unknown');
		expect(unknown.status).toBe(401);
		expect(unknown.headers.get('Content-Type')).toContain('application/json');
		const health = await app.request('/api/v1/health');
		expect(await health.json()).toEqual({ status: 'ok' });
	});

	it('配信ディレクトリの外のファイルは返さない', async () => {
		symlinkSync(path.join(t.dir, 'secret.txt'), path.join(webRoot, 'link.txt'));
		const app = setup();
		for (const url of [
			'/../secret.txt',
			'/%2e%2e/secret.txt',
			'/assets/%2e%2e/%2e%2e/secret.txt',
			'/link.txt',
		]) {
			const res = await app.request(url);
			expect(res.status, url).toBe(404);
			expect(await res.text()).not.toContain('secret');
		}
	});

	it('変更系のメソッドや HEAD は扱いを分ける', async () => {
		const app = setup();
		const head = await app.request('/', { method: 'HEAD' });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe('');
		const post = await app.request('/', {
			method: 'POST',
			headers: { Origin: 'http://localhost' },
		});
		expect(post.status).toBe(404);
	});

	it('webRoot を渡さなければ静的ファイルを配信しない', async () => {
		const res = await setup(false).request('/');
		expect(res.status).toBe(404);
	});
});

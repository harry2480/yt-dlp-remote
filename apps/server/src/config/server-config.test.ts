import { describe, expect, it } from 'vitest';
import { resolveServerConfig } from './server-config';

const none = () => false;

describe('resolveServerConfig', () => {
	it('待受アドレスは 127.0.0.1 に固定し、既定のポートは 3000', () => {
		const config = resolveServerConfig({ HOME: '/Users/example' }, none);
		expect(config.host).toBe('127.0.0.1');
		expect(config.port).toBe(3000);
		expect(config.allowedOrigins).toEqual([]);
		expect(config.webRoot).toBeNull();
	});

	it('ポートと公開オリジンを環境変数で変えられる', () => {
		const config = resolveServerConfig(
			{
				LIVEKEEPER_PORT: '3100',
				LIVEKEEPER_PUBLIC_ORIGIN: 'https://mac.example.ts.net/, https://other.example.ts.net',
			},
			none,
		);
		expect(config.port).toBe(3100);
		expect(config.allowedOrigins).toEqual([
			'https://mac.example.ts.net',
			'https://other.example.ts.net',
		]);
	});

	it('正しくないポート・オリジン・相対パスは起動時にエラーにする', () => {
		expect(() => resolveServerConfig({ LIVEKEEPER_PORT: '0' }, none)).toThrow();
		expect(() => resolveServerConfig({ LIVEKEEPER_PORT: 'abc' }, none)).toThrow();
		expect(() => resolveServerConfig({ LIVEKEEPER_PUBLIC_ORIGIN: 'not a url' }, none)).toThrow();
		expect(() => resolveServerConfig({ LIVEKEEPER_PUBLIC_ORIGIN: 'file:///etc' }, none)).toThrow();
		expect(() => resolveServerConfig({ LIVEKEEPER_YTDLP_PATH: 'yt-dlp' }, none)).toThrow();
		expect(() => resolveServerConfig({ LIVEKEEPER_WEB_DIR: 'dist' }, none)).toThrow();
	});

	it('依存ツールは指定された絶対パス、なければ Homebrew の既定の場所から探す', () => {
		const config = resolveServerConfig(
			{ LIVEKEEPER_YTDLP_PATH: '/Users/example/bin/yt-dlp' },
			(file) => file === '/usr/local/bin/ffmpeg',
		);
		expect(config.executables).toEqual({
			'yt-dlp': '/Users/example/bin/yt-dlp',
			ffmpeg: '/usr/local/bin/ffmpeg',
			ffprobe: undefined,
		});
	});

	it('動画のメタデータの取得は既定で行い、LIVEKEEPER_METADATA_LOOKUP=off で止められる', () => {
		expect(resolveServerConfig({}, none).metadataLookup).toBe(true);
		expect(resolveServerConfig({ LIVEKEEPER_METADATA_LOOKUP: 'on' }, none).metadataLookup).toBe(
			true,
		);
		expect(resolveServerConfig({ LIVEKEEPER_METADATA_LOOKUP: 'off' }, none).metadataLookup).toBe(
			false,
		);
		expect(() => resolveServerConfig({ LIVEKEEPER_METADATA_LOOKUP: 'no' }, none)).toThrow();
	});

	it('Web UI は index.html があるときだけ配信する', () => {
		const config = resolveServerConfig(
			{ LIVEKEEPER_WEB_DIR: '/srv/web' },
			(file) => file === '/srv/web/index.html',
		);
		expect(config.webRoot).toBe('/srv/web');
	});
});

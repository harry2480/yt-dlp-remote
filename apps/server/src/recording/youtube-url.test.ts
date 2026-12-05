import { describe, expect, it } from 'vitest';
import { buildCanonicalWatchUrl, isValidVideoId, normalizeYouTubeUrl } from './youtube-url';

const ID = 'dQw4w9WgXcQ';
const CANONICAL = `https://www.youtube.com/watch?v=${ID}`;

describe('normalizeYouTubeUrl', () => {
	it.each([
		['youtube.com/watch', `https://youtube.com/watch?v=${ID}`],
		['www.youtube.com/watch', `https://www.youtube.com/watch?v=${ID}&t=30s`],
		['youtube.com/live', `https://www.youtube.com/live/${ID}`],
		['youtube.com/live（共有パラメータ付き）', `https://youtube.com/live/${ID}?si=abcDEF123`],
		['youtu.be', `https://youtu.be/${ID}`],
		['YouTube アプリの共有 URL', `https://youtu.be/${ID}?si=Xyz_123-abc`],
		['m.youtube.com/watch', `https://m.youtube.com/watch?v=${ID}&feature=share`],
		['スキーム省略', `youtube.com/watch?v=${ID}`],
		['前後の空白', `  https://youtu.be/${ID}  `],
		['プレイリスト付きの動画 URL', `https://www.youtube.com/watch?v=${ID}&list=PL1234567890`],
		[
			'クエリのパーセントエンコード（デコード後に検証）',
			'https://www.youtube.com/watch?v=%64Qw4w9WgXcQ',
		],
		['大文字のホスト', `https://WWW.YOUTUBE.COM/watch?v=${ID}`],
	])('%s から動画 ID を抽出して正規化する', (_label, input) => {
		expect(normalizeYouTubeUrl(input)).toEqual({ ok: true, videoId: ID, url: CANONICAL });
	});

	it.each([
		['空文字', '', 'invalid_url'],
		['URL でない文字列', 'not a url', 'invalid_url'],
		['他ドメイン', `https://example.com/watch?v=${ID}`, 'unsupported_host'],
		[
			'YouTube に似た他ドメイン',
			`https://youtube.com.evil.example/watch?v=${ID}`,
			'unsupported_host',
		],
		[
			'youtube.com のサブドメイン以外',
			`https://music.youtube.com/watch?v=${ID}`,
			'unsupported_host',
		],
		[
			'プレイリスト専用 URL',
			'https://www.youtube.com/playlist?list=PL1234567890',
			'unsupported_path',
		],
		['v の無い watch', 'https://www.youtube.com/watch?list=PL1234567890', 'unsupported_path'],
		['v が複数', `https://www.youtube.com/watch?v=${ID}&v=aaaaaaaaaaa`, 'unsupported_path'],
		['チャンネル URL', 'https://www.youtube.com/@channel/live', 'unsupported_path'],
		['shorts', `https://www.youtube.com/shorts/${ID}`, 'unsupported_path'],
		['youtu.be の余分なパス', `https://youtu.be/${ID}/extra`, 'unsupported_path'],
		['短すぎる ID', 'https://youtu.be/abc', 'invalid_video_id'],
		['長すぎる ID', `https://youtu.be/${ID}x`, 'invalid_video_id'],
		['許可されない文字', 'https://www.youtube.com/watch?v=dQw4w9WgX$Q', 'invalid_video_id'],
		['オプションに見える ID', 'https://www.youtube.com/watch?v=--exec=rm-r', 'invalid_video_id'],
		['javascript スキーム', 'javascript:alert(1)', 'invalid_url'],
		['file スキーム', 'file:///etc/passwd', 'invalid_url'],
		['認証情報付き', `https://user:pass@www.youtube.com/watch?v=${ID}`, 'invalid_url'],
		['独自ポート', `https://www.youtube.com:8443/watch?v=${ID}`, 'invalid_url'],
		[
			'バックスラッシュでホストを偽装',
			`https://www.youtube.com\\@evil.example/watch?v=${ID}`,
			'unsupported_path',
		],
		[
			'パス中のパーセントエンコード ID',
			'https://www.youtube.com/live/%64Qw4w9WgXcQ',
			'invalid_video_id',
		],
		['途中に空白', `https://youtu.be/${ID} --exec x`, 'invalid_url'],
	])('%s は拒否する', (_label, input, error) => {
		expect(normalizeYouTubeUrl(input)).toEqual({ ok: false, error });
	});
});

describe('isValidVideoId', () => {
	it('11 文字の英数字・ハイフン・アンダースコアのみ許可する', () => {
		expect(isValidVideoId('abc_DEF-123')).toBe(true);
		expect(isValidVideoId('abc_DEF-12')).toBe(false);
		expect(isValidVideoId('abc DEF-123')).toBe(false);
		expect(isValidVideoId('abc/DEF-123')).toBe(false);
	});
});

describe('buildCanonicalWatchUrl', () => {
	it('不正な ID では URL を作らない', () => {
		expect(() => buildCanonicalWatchUrl('../../etc/x')).toThrow();
	});
});

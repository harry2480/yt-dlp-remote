import { describe, expect, it } from 'vitest';
import {
	buildChannelCheckCommand,
	buildChannelLiveUrl,
	describeCheckError,
	interpretChannelCheck,
} from './channel-live-status';

const CHANNEL = 'UCabcdefghijklmnopqrstuv';
const VIDEO = 'dQw4w9WgXcQ';

function liveJson(overrides: Record<string, unknown> = {}) {
	return JSON.stringify({
		id: VIDEO,
		title: '【歌枠】夜の配信',
		channel: 'テストチャンネル',
		channel_id: CHANNEL,
		live_status: 'is_live',
		is_live: true,
		availability: 'public',
		...overrides,
	});
}

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' });

describe('buildChannelLiveUrl', () => {
	it('チャンネル ID から /live の URL を組み立てる', () => {
		expect(buildChannelLiveUrl(CHANNEL)).toBe(`https://www.youtube.com/channel/${CHANNEL}/live`);
	});

	it('形式の正しくないチャンネル ID は受け付けない', () => {
		expect(() => buildChannelLiveUrl('UCshort')).toThrow();
		expect(() => buildChannelLiveUrl(`${CHANNEL}/../x`)).toThrow();
		expect(() => buildChannelLiveUrl('--exec=rm')).toThrow();
	});
});

describe('buildChannelCheckCommand', () => {
	it('--ignore-config を付け、URL の前に -- を置き、JSON で出力させる', () => {
		const command = buildChannelCheckCommand({
			executablePath: '/opt/homebrew/bin/yt-dlp',
			youtubeChannelId: CHANNEL,
		});
		expect(command.file).toBe('/opt/homebrew/bin/yt-dlp');
		expect(command.args).toContain('--ignore-config');
		expect(command.args).toContain('--dump-single-json');
		expect(command.args).toContain('--flat-playlist');
		expect(command.args.slice(-2)).toEqual([
			'--',
			`https://www.youtube.com/channel/${CHANNEL}/live`,
		]);
	});

	it('実行ファイルは絶対パスに限る', () => {
		expect(() =>
			buildChannelCheckCommand({ executablePath: 'yt-dlp', youtubeChannelId: CHANNEL }),
		).toThrow();
	});
});

describe('interpretChannelCheck', () => {
	it('公開で配信中なら、動画 ID・タイトル・チャンネル名を返す', () => {
		expect(interpretChannelCheck(ok(liveJson()), CHANNEL)).toEqual({
			ok: true,
			live: { videoId: VIDEO, title: '【歌枠】夜の配信', channelName: 'テストチャンネル' },
		});
	});

	it('live_status が無い場合は is_live で判断する', () => {
		const result = interpretChannelCheck(ok(liveJson({ live_status: undefined })), CHANNEL);
		expect(result).toMatchObject({ ok: true, live: { videoId: VIDEO } });
		const notLive = interpretChannelCheck(
			ok(liveJson({ live_status: undefined, is_live: false })),
			CHANNEL,
		);
		expect(notLive).toEqual({ ok: true, live: null, reason: 'offline' });
	});

	it('配信予定の枠は対象にしない', () => {
		expect(
			interpretChannelCheck(ok(liveJson({ live_status: 'is_upcoming', is_live: false })), CHANNEL),
		).toEqual({ ok: true, live: null, reason: 'upcoming' });
		expect(
			interpretChannelCheck(
				{
					exitCode: 1,
					stdout: '',
					stderr: 'ERROR: [youtube] x: This live event will begin in 3 hours.',
				},
				CHANNEL,
			),
		).toEqual({ ok: true, live: null, reason: 'upcoming' });
	});

	it('配信が終わった動画やアーカイブは対象にしない', () => {
		for (const status of ['was_live', 'not_live', 'post_live']) {
			expect(
				interpretChannelCheck(ok(liveJson({ live_status: status, is_live: false })), CHANNEL),
			).toEqual({ ok: true, live: null, reason: 'offline' });
		}
	});

	it('公開でない配信（メンバー限定・限定公開・不明）は対象にしない', () => {
		for (const availability of ['subscriber_only', 'unlisted', 'needs_auth', null, undefined]) {
			expect(interpretChannelCheck(ok(liveJson({ availability })), CHANNEL)).toEqual({
				ok: true,
				live: null,
				reason: 'not_public',
			});
		}
	});

	it('別のチャンネルの動画は対象にしない', () => {
		expect(
			interpretChannelCheck(ok(liveJson({ channel_id: 'UCzzzzzzzzzzzzzzzzzzzzzz' })), CHANNEL),
		).toEqual({ ok: true, live: null, reason: 'other_channel' });
	});

	it('チャンネルの一覧が返った場合は配信していないとみなす', () => {
		expect(
			interpretChannelCheck(
				ok(JSON.stringify({ _type: 'playlist', id: CHANNEL, entries: [] })),
				CHANNEL,
			),
		).toEqual({ ok: true, live: null, reason: 'offline' });
	});

	it('配信していないときのエラーは、確認の成功として扱う', () => {
		expect(
			interpretChannelCheck(
				{
					exitCode: 1,
					stdout: '',
					stderr: `ERROR: [youtube:tab] ${CHANNEL}: The channel is not currently live`,
				},
				CHANNEL,
			),
		).toEqual({ ok: true, live: null, reason: 'offline' });
	});

	it('それ以外のエラーは失敗として、要約をマスクして返す', () => {
		const result = interpretChannelCheck(
			{
				exitCode: 1,
				stdout: '',
				stderr: 'WARNING: x\nERROR: failed https://example.com/?token=SECRETVALUE123\n',
			},
			CHANNEL,
		);
		expect(result).toMatchObject({ ok: false, code: 'ytdlp_failed' });
		if (result.ok) throw new Error('unreachable');
		expect(result.detail).toContain('ERROR: failed');
		expect(result.detail).not.toContain('SECRETVALUE123');
	});

	it('JSON として読めない・動画 ID の形式が違う出力は失敗にする', () => {
		expect(interpretChannelCheck(ok('not json'), CHANNEL)).toMatchObject({
			ok: false,
			code: 'invalid_output',
		});
		expect(interpretChannelCheck(ok('[]'), CHANNEL)).toMatchObject({
			ok: false,
			code: 'invalid_output',
		});
		expect(interpretChannelCheck(ok(liveJson({ id: '../../etc' })), CHANNEL)).toMatchObject({
			ok: false,
			code: 'invalid_output',
		});
	});

	it('タイトルが無ければ null、長すぎるタイトルは切る', () => {
		const noTitle = interpretChannelCheck(ok(liveJson({ title: undefined })), CHANNEL);
		expect(noTitle).toMatchObject({ ok: true, live: { title: null } });
		const long = interpretChannelCheck(ok(liveJson({ title: 'あ'.repeat(1_000) })), CHANNEL);
		expect(long.ok && long.live?.title?.length).toBe(300);
	});
});

describe('describeCheckError', () => {
	it('失敗の種類ごとの文言に、要約を付ける', () => {
		expect(describeCheckError({ code: 'timeout', detail: null })).toBe(
			'配信状態の確認が時間内に終わりませんでした',
		);
		expect(describeCheckError({ code: 'ytdlp_failed', detail: 'ERROR: HTTP Error 429' })).toBe(
			'yt-dlp で配信状態を確認できませんでした: ERROR: HTTP Error 429',
		);
	});
});

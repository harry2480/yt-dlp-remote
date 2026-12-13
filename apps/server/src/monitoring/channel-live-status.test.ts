import { describe, expect, it } from 'vitest';
import {
	buildChannelCheckCommand,
	buildChannelLiveUrl,
	buildVideoCheckCommand,
	describeCheckError,
	interpretChannelCheck,
	interpretStreamEndCheck,
	interpretVideoCheck,
	liveCandidates,
	MAX_LIVE_CANDIDATES,
	MAX_LIVE_LIST_ENTRIES,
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
			streams: [{ videoId: VIDEO, title: '【歌枠】夜の配信', channelName: 'テストチャンネル' }],
			reason: null,
		});
	});

	it('live_status が無い場合は is_live で判断する', () => {
		const result = interpretChannelCheck(ok(liveJson({ live_status: undefined })), CHANNEL);
		expect(result).toMatchObject({ ok: true, streams: [{ videoId: VIDEO }] });
		const notLive = interpretChannelCheck(
			ok(liveJson({ live_status: undefined, is_live: false })),
			CHANNEL,
		);
		expect(notLive).toEqual({ ok: true, streams: [], reason: 'offline' });
	});

	it('配信予定の枠は対象にしない', () => {
		expect(
			interpretChannelCheck(ok(liveJson({ live_status: 'is_upcoming', is_live: false })), CHANNEL),
		).toEqual({ ok: true, streams: [], reason: 'upcoming' });
		expect(
			interpretChannelCheck(
				{
					exitCode: 1,
					stdout: '',
					stderr: 'ERROR: [youtube] x: This live event will begin in 3 hours.',
				},
				CHANNEL,
			),
		).toEqual({ ok: true, streams: [], reason: 'upcoming' });
	});

	it('配信が終わった動画やアーカイブは対象にしない', () => {
		for (const status of ['was_live', 'not_live', 'post_live']) {
			expect(
				interpretChannelCheck(ok(liveJson({ live_status: status, is_live: false })), CHANNEL),
			).toEqual({ ok: true, streams: [], reason: 'offline' });
		}
	});

	it('公開でない配信（メンバー限定・限定公開・不明）は対象にしない', () => {
		for (const availability of ['subscriber_only', 'unlisted', 'needs_auth', null, undefined]) {
			expect(interpretChannelCheck(ok(liveJson({ availability })), CHANNEL)).toEqual({
				ok: true,
				streams: [],
				reason: 'not_public',
			});
		}
	});

	it('別のチャンネルの動画は対象にしない', () => {
		expect(
			interpretChannelCheck(ok(liveJson({ channel_id: 'UCzzzzzzzzzzzzzzzzzzzzzz' })), CHANNEL),
		).toEqual({ ok: true, streams: [], reason: 'other_channel' });
	});

	it('ライブの一覧が返った場合は、先頭から配信中の動画を候補にする', () => {
		const entries = [
			{ id: 'archive0001', live_status: 'was_live' },
			{ id: 'upcoming001', live_status: 'is_upcoming' },
			{ id: 'liveNow0001', live_status: 'is_live' },
			{ id: 'liveNow0002', is_live: true },
			{ id: '../bad', live_status: 'is_live' },
			'not an object',
		];
		expect(
			interpretChannelCheck(
				ok(JSON.stringify({ _type: 'playlist', id: CHANNEL, entries })),
				CHANNEL,
			),
		).toEqual({ ok: true, candidates: ['liveNow0001', 'liveNow0002'] });
	});

	it('ライブの一覧に配信中の動画が無ければ候補は空', () => {
		const entries = [{ id: 'archive0001', live_status: 'was_live' }];
		expect(
			interpretChannelCheck(
				ok(JSON.stringify({ _type: 'playlist', id: CHANNEL, entries })),
				CHANNEL,
			),
		).toEqual({ ok: true, candidates: [] });
		expect(
			interpretChannelCheck(ok(JSON.stringify({ _type: 'playlist', id: CHANNEL })), CHANNEL),
		).toEqual({ ok: true, candidates: [] });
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
		).toEqual({ ok: true, streams: [], reason: 'offline' });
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
		expect(noTitle).toMatchObject({ ok: true, streams: [{ title: null }] });
		const long = interpretChannelCheck(ok(liveJson({ title: 'あ'.repeat(1_000) })), CHANNEL);
		expect(long.ok && 'streams' in long && long.streams[0]?.title?.length).toBe(300);
	});
});

describe('liveCandidates', () => {
	const archive = (n: number) => ({
		id: `archive${String(n).padStart(4, '0')}`,
		live_status: 'was_live',
	});
	const live = (n: number) => ({
		id: `liveNow${String(n).padStart(4, '0')}`,
		live_status: 'is_live',
	});

	it(`先頭の ${MAX_LIVE_LIST_ENTRIES} 件より後ろの配信は候補にしない`, () => {
		const entries = [
			...Array.from({ length: MAX_LIVE_LIST_ENTRIES }, (_, i) => archive(i)),
			live(1),
		];
		expect(liveCandidates(entries)).toEqual([]);
		const within = [
			...Array.from({ length: MAX_LIVE_LIST_ENTRIES - 1 }, (_, i) => archive(i)),
			live(1),
		];
		expect(liveCandidates(within)).toEqual(['liveNow0001']);
	});

	it(`候補は ${MAX_LIVE_CANDIDATES} 件までにし、重複を除く`, () => {
		const entries = [live(1), live(1), live(2), live(3), live(4), live(5)];
		expect(liveCandidates(entries)).toEqual(['liveNow0001', 'liveNow0002', 'liveNow0003']);
	});
});

describe('interpretVideoCheck', () => {
	it('公開で配信中、かつ監視しているチャンネルの動画なら録画の対象にする', () => {
		expect(interpretVideoCheck(ok(liveJson()), CHANNEL)).toMatchObject({
			ok: true,
			streams: [{ videoId: VIDEO }],
		});
	});

	it('一覧からたどった動画は、チャンネル ID が無ければ対象にしない', () => {
		expect(interpretVideoCheck(ok(liveJson({ channel_id: undefined })), CHANNEL)).toEqual({
			ok: true,
			streams: [],
			reason: 'other_channel',
		});
		expect(
			interpretVideoCheck(ok(liveJson({ channel_id: 'UCzzzzzzzzzzzzzzzzzzzzzz' })), CHANNEL),
		).toMatchObject({ streams: [], reason: 'other_channel' });
	});

	it('公開でない・配信が終わった動画は対象にしない', () => {
		expect(interpretVideoCheck(ok(liveJson({ availability: 'unlisted' })), CHANNEL)).toMatchObject({
			streams: [],
			reason: 'not_public',
		});
		expect(
			interpretVideoCheck(ok(liveJson({ live_status: 'post_live', is_live: false })), CHANNEL),
		).toMatchObject({ streams: [], reason: 'offline' });
	});

	it('一覧が返った・エラーで終わった場合は失敗にする', () => {
		expect(
			interpretVideoCheck(ok(JSON.stringify({ _type: 'playlist', entries: [] })), CHANNEL),
		).toMatchObject({ ok: false, code: 'invalid_output' });
		expect(
			interpretVideoCheck({ exitCode: 1, stdout: '', stderr: 'ERROR: HTTP Error 429' }, CHANNEL),
		).toMatchObject({ ok: false, code: 'ytdlp_failed' });
	});
});

describe('buildVideoCheckCommand', () => {
	it('検証した動画 ID から組み立てた URL を -- の後に渡す', () => {
		const command = buildVideoCheckCommand({
			executablePath: '/usr/local/bin/yt-dlp',
			videoId: VIDEO,
		});
		expect(command.args).toContain('--ignore-config');
		expect(command.args.slice(-2)).toEqual(['--', `https://www.youtube.com/watch?v=${VIDEO}`]);
		expect(() =>
			buildVideoCheckCommand({ executablePath: '/usr/local/bin/yt-dlp', videoId: '--exec' }),
		).toThrow();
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

describe('interpretStreamEndCheck', () => {
	it.each(['post_live', 'was_live', 'not_live'])(
		'live_status が %s なら配信は終わっている',
		(status) => {
			expect(interpretStreamEndCheck(ok(liveJson({ live_status: status, is_live: false })))).toBe(
				true,
			);
		},
	);

	it('配信中なら終わっていない', () => {
		expect(interpretStreamEndCheck(ok(liveJson()))).toBe(false);
	});

	it('配信予定なら終わっていない（JSON でもエラーでも）', () => {
		expect(interpretStreamEndCheck(ok(liveJson({ live_status: 'is_upcoming' })))).toBe(false);
		expect(
			interpretStreamEndCheck({
				exitCode: 1,
				stdout: '',
				stderr: 'ERROR: [youtube] abc: This live event will begin in 3 hours.',
			}),
		).toBe(false);
	});

	it('確かめられなければ null を返す', () => {
		expect(
			interpretStreamEndCheck({ exitCode: 1, stdout: '', stderr: 'ERROR: HTTP Error 429' }),
		).toBeNull();
		expect(interpretStreamEndCheck(ok('not json'))).toBeNull();
		expect(
			interpretStreamEndCheck(ok(JSON.stringify({ _type: 'playlist', entries: [] }))),
		).toBeNull();
		expect(interpretStreamEndCheck(ok(liveJson({ live_status: undefined })))).toBeNull();
		expect(interpretStreamEndCheck(ok(liveJson({ live_status: 'unknown_status' })))).toBeNull();
	});
});

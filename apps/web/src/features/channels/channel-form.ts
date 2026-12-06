import {
	type ChannelResponse,
	type CreateChannelRequest,
	createChannelRequestSchema,
	extractYouTubeChannelId,
	type RecordingQuality,
	type UpdateChannelRequest,
	updateChannelRequestSchema,
} from '@app/shared';

/**
 * チャンネルの登録・編集の入力（要件定義 FR-014）。
 * キーワードは 1 行に 1 つ入力する（キーワードに読点やカンマを含められるように）。
 */
export type ChannelForm = {
	/** チャンネル ID、または https://www.youtube.com/channel/<ID> の URL */
	channel: string;
	name: string;
	enabled: boolean;
	quality: RecordingQuality;
	includeKeywords: string;
	excludeKeywords: string;
};

type Built<T> = { ok: true; body: T } | { ok: false; message: string };

export function emptyChannelForm(quality: RecordingQuality): ChannelForm {
	return {
		channel: '',
		name: '',
		enabled: true,
		quality,
		includeKeywords: '',
		excludeKeywords: '',
	};
}

export function channelToForm(channel: ChannelResponse): ChannelForm {
	return {
		channel: channel.youtubeChannelId,
		name: channel.name,
		enabled: channel.enabled,
		quality: channel.quality,
		includeKeywords: channel.includeKeywords.join('\n'),
		excludeKeywords: channel.excludeKeywords.join('\n'),
	};
}

/** 1 行に 1 つのキーワードを配列にする。空行は除く */
export function splitKeywords(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== '');
}

const INVALID_MESSAGE =
	'入力内容を確認してください（キーワードは 1 つ 100 文字以内、それぞれ 50 個まで）';

/** 入力から POST /channels の本文を作る */
export function buildChannelCreate(form: ChannelForm): Built<CreateChannelRequest> {
	const youtubeChannelId = extractYouTubeChannelId(form.channel);
	if (!youtubeChannelId) {
		return {
			ok: false,
			message:
				'チャンネル ID（UC で始まる 24 文字）か、https://www.youtube.com/channel/… の URL を入力してください',
		};
	}
	if (form.name.trim() === '') return { ok: false, message: '名前を入力してください' };
	const parsed = createChannelRequestSchema.safeParse({
		youtubeChannelId,
		name: form.name,
		enabled: form.enabled,
		quality: form.quality,
		includeKeywords: splitKeywords(form.includeKeywords),
		excludeKeywords: splitKeywords(form.excludeKeywords),
	});
	return parsed.success ? { ok: true, body: parsed.data } : { ok: false, message: INVALID_MESSAGE };
}

/** 入力から PATCH /channels/:id の本文を作る。変えた項目だけを送る（チャンネル ID は変えられない） */
export function buildChannelUpdate(
	form: ChannelForm,
	initial: ChannelForm,
): Built<UpdateChannelRequest> {
	const patch: Record<string, unknown> = {};
	if (form.name !== initial.name) {
		if (form.name.trim() === '') return { ok: false, message: '名前を入力してください' };
		patch.name = form.name;
	}
	if (form.enabled !== initial.enabled) patch.enabled = form.enabled;
	if (form.quality !== initial.quality) patch.quality = form.quality;
	for (const key of ['includeKeywords', 'excludeKeywords'] as const) {
		const next = splitKeywords(form[key]);
		if (next.join('\n') !== splitKeywords(initial[key]).join('\n')) patch[key] = next;
	}
	if (Object.keys(patch).length === 0) return { ok: false, message: '変更された項目がありません' };
	const parsed = updateChannelRequestSchema.safeParse(patch);
	return parsed.success ? { ok: true, body: parsed.data } : { ok: false, message: INVALID_MESSAGE };
}

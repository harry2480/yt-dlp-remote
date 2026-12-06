import type { ChannelListResponse, ChannelRuleListResponse } from '@app/shared';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';

export const CHANNELS_KEY = ['channels'] as const;

/** 登録したチャンネル（登録した順） */
export function useChannels() {
	return useQuery({
		queryKey: CHANNELS_KEY,
		queryFn: () => apiFetch<ChannelListResponse>('/channels'),
	});
}

/** チャンネルの定期録画ルールのキー。チャンネルの一覧と一緒に取り直せるよう CHANNELS_KEY の下に置く */
export function channelRulesKey(channelId: string) {
	return [...CHANNELS_KEY, channelId, 'rules'] as const;
}

/** チャンネルの定期録画ルール（登録した順） */
export function useChannelRules(channelId: string) {
	return useQuery({
		queryKey: channelRulesKey(channelId),
		queryFn: () => apiFetch<ChannelRuleListResponse>(`/channels/${channelId}/rules`),
	});
}

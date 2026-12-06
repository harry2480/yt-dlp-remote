import type { ChannelListResponse } from '@app/shared';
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

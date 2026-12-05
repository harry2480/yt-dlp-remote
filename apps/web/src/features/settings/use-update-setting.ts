import type { SettingsResponse, UpdateSettingsRequest } from '@app/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SETTINGS_KEY } from '@/features/dashboard/queries';
import { apiSend } from '@/lib/api';

type Context = { previous: SettingsResponse | undefined };

/**
 * 設定を 1 項目ずつ PATCH /settings で変更する（api.md §5.2）。
 * 画面には先に新しい値を出し、失敗したら変えた項目だけを元の値に戻す
 */
export function useUpdateSetting() {
	const queryClient = useQueryClient();
	return useMutation<SettingsResponse, Error, UpdateSettingsRequest, Context>({
		mutationFn: (patch) => apiSend<SettingsResponse>('PATCH', '/settings', patch),
		onMutate: async (patch) => {
			await queryClient.cancelQueries({ queryKey: SETTINGS_KEY });
			const previous = queryClient.getQueryData<SettingsResponse>(SETTINGS_KEY);
			if (previous) {
				queryClient.setQueryData<SettingsResponse>(SETTINGS_KEY, {
					...previous,
					settings: { ...previous.settings, ...patch },
				});
			}
			return { previous };
		},
		onError: (_error, patch, context) => {
			const previous = context?.previous;
			if (!previous) return;
			// 他の項目の変更（並行して成功したもの）を巻き戻さないよう、この変更の項目だけを戻す
			const restored = Object.fromEntries(
				Object.keys(patch).map((key) => [key, previous.settings[key as keyof typeof patch]]),
			);
			queryClient.setQueryData<SettingsResponse>(SETTINGS_KEY, (current) =>
				current ? { ...current, settings: { ...current.settings, ...restored } } : current,
			);
		},
		onSuccess: (data) => {
			queryClient.setQueryData(SETTINGS_KEY, data);
		},
	});
}

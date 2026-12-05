import type { Settings, SettingsResponse, UpdateSettingsRequest } from '@app/shared';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import { SETTINGS_KEY } from '@/features/dashboard/queries';
import { apiSend } from '@/lib/api';

const UPDATE_SETTING_KEY = ['settings', 'update'] as const;

type SettingChange = { patch: UpdateSettingsRequest; label: string };

/**
 * 設定を 1 項目ずつ PATCH /settings で変更する（api.md §5.2）。
 * 変更は順に 1 件ずつ送り（応答の順序が入れ替わらないように）、成功した応答で設定を置き換える。
 * 送信中の値は usePendingSettings で画面に重ねるため、失敗した変更はそのまま消えて保存値に戻る
 */
export function useUpdateSetting(handlers: {
	onSaved: (label: string) => void;
	onFailed: (error: Error, label: string) => void;
}) {
	const queryClient = useQueryClient();
	const mutation = useMutation<SettingsResponse, Error, SettingChange>({
		mutationKey: UPDATE_SETTING_KEY,
		scope: { id: 'settings' },
		mutationFn: ({ patch }) => apiSend<SettingsResponse>('PATCH', '/settings', patch),
		// mutate() に渡すコールバックは最後の呼び出しの分しか呼ばれないため、ここで変更ごとに知らせる
		onSuccess: (data, { label }) => {
			queryClient.setQueryData(SETTINGS_KEY, data);
			handlers.onSaved(label);
		},
		onError: (error, { label }) => handlers.onFailed(error, label),
	});
	return (patch: UpdateSettingsRequest, label: string) => mutation.mutate({ patch, label });
}

/** 保存値に、送信中（送信待ちを含む）の変更を古い順に重ねた値 */
export function usePendingSettings(saved: Settings): Settings {
	const pending = useMutationState({
		filters: { mutationKey: UPDATE_SETTING_KEY, status: 'pending' },
		select: (mutation) => (mutation.state.variables as SettingChange | undefined)?.patch,
	});
	return pending.reduce<Settings>(
		(settings, patch) => (patch ? { ...settings, ...patch } : settings),
		saved,
	);
}

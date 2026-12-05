import type { ServerEvent } from '@app/shared';

/**
 * サーバー内のイベント配信（要件定義 §14）。
 * 履歴を持たず、その時点の購読者へ渡すだけにする（§14.2 イベント履歴を無制限に蓄積しない）。
 * 再接続した画面は API で最新の状態を取り直す。
 */
export type EventListener = (event: ServerEvent) => void;

export type EventBus = {
	publish(event: ServerEvent): void;
	/** 購読を始める。戻り値の関数で購読をやめる */
	subscribe(listener: EventListener): () => void;
	subscriberCount(): number;
};

export function createEventBus(
	options: { onListenerError?: (error: unknown) => void } = {},
): EventBus {
	const listeners = new Set<EventListener>();
	return {
		publish(event) {
			for (const listener of [...listeners]) {
				// 購読者の失敗を発行元（録画ワーカーなど）へ伝えない
				try {
					listener(event);
				} catch (error) {
					options.onListenerError?.(error);
				}
			}
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		subscriberCount: () => listeners.size,
	};
}

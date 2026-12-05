import { useSyncExternalStore } from 'react';

/**
 * Mac（サーバー）との接続状態（要件定義 §12.9）。
 * API の呼び出し結果から更新する。ブラウザの online / offline だけでは Mac のスリープなどを判断できない。
 */

type ConnectionState = {
	reachable: boolean;
	/** 最後にサーバーから正常な応答を受け取った日時。キャッシュ表示の「最終取得日時」に使う */
	lastReachedAt: Date | null;
};

type Listener = () => void;

export function createConnectionStore(now: () => Date = () => new Date()) {
	let state: ConnectionState = { reachable: true, lastReachedAt: null };
	const listeners = new Set<Listener>();
	function set(next: ConnectionState) {
		state = next;
		for (const listener of listeners) listener();
	}
	return {
		getState: () => state,
		subscribe(listener: Listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		/** サーバーから応答を受け取った。正常な応答のときだけ最終取得日時を更新する */
		markReachable(succeeded = true) {
			if (succeeded) set({ reachable: true, lastReachedAt: now() });
			else if (!state.reachable) set({ ...state, reachable: true });
		},
		markUnreachable() {
			if (state.reachable) set({ ...state, reachable: false });
		},
	};
}

const store = createConnectionStore();

export const markReachable = store.markReachable;
export const markUnreachable = store.markUnreachable;

export function useConnection(): ConnectionState {
	return useSyncExternalStore(store.subscribe, store.getState);
}

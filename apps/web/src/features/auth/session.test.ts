import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { resetToLoggedOut, SESSION_QUERY_KEY } from './session';

describe('resetToLoggedOut', () => {
	it('表示中の画面が見ているセッションを null にし、他の情報を捨てる', () => {
		const client = new QueryClient();
		client.setQueryData(SESSION_QUERY_KEY, {
			authenticated: true,
			expiresAt: '2027-01-01T00:00:00Z',
		});
		client.setQueryData(['recordings'], { items: [1] });
		const observer = new QueryObserver(client, {
			queryKey: SESSION_QUERY_KEY,
			queryFn: () => null,
			enabled: false,
		});
		const seen: unknown[] = [];
		const unsubscribe = observer.subscribe((result) => seen.push(result.data));

		resetToLoggedOut(client);

		expect(seen.at(-1)).toBeNull();
		expect(observer.getCurrentResult().data).toBeNull();
		expect(client.getQueryData(['recordings'])).toBeUndefined();
		unsubscribe();
	});
});

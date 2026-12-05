import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { RouterProvider } from 'react-router';
import { createQueryClient } from '@/lib/query-client';
import { createRouter } from '@/router';

/** 画面の土台。サーバー状態の取得とルーティングを用意する */
export function App() {
	const [queryClient] = useState(createQueryClient);
	const [router] = useState(createRouter);
	return (
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>
	);
}

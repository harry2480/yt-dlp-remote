import { createBrowserRouter } from 'react-router';
import { AppLayout } from '@/components/layout/app-layout';
import { HistoryPage } from '@/routes/history';
import { HomePage } from '@/routes/home';
import { NotFoundPage } from '@/routes/not-found';
import { SchedulesPage } from '@/routes/schedules';
import { SettingsPage } from '@/routes/settings';

/** 画面のルーティング。サーバーは API 以外のパスに index.html を返す（SPA） */
export function createRouter() {
	return createBrowserRouter([
		{
			element: <AppLayout />,
			children: [
				{ index: true, element: <HomePage /> },
				{ path: 'schedules', element: <SchedulesPage /> },
				{ path: 'history', element: <HistoryPage /> },
				{ path: 'settings', element: <SettingsPage /> },
				{ path: '*', element: <NotFoundPage /> },
			],
		},
	]);
}

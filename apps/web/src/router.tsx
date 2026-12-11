import { createBrowserRouter } from 'react-router';
import { AppLayout } from '@/components/layout/app-layout';
import { LoginPage } from '@/features/auth/login-page';
import { RequireAuth } from '@/features/auth/require-auth';
import { ResetPasswordPage } from '@/features/auth/reset-password-page';
import { ChannelsPage } from '@/routes/channels';
import { HistoryPage } from '@/routes/history';
import { HomePage } from '@/routes/home';
import { NewRecordingPage } from '@/routes/new-recording';
import { NotFoundPage } from '@/routes/not-found';
import { RecordingDetailPage } from '@/routes/recording-detail';
import { SchedulesPage } from '@/routes/schedules';
import { SettingsPage } from '@/routes/settings';

/** 画面のルーティング。サーバーは API 以外のパスに index.html を返す（SPA） */
export function createRouter() {
	return createBrowserRouter([
		{ path: 'login', element: <LoginPage /> },
		{ path: 'reset-password', element: <ResetPasswordPage /> },
		{
			element: (
				<RequireAuth>
					<AppLayout />
				</RequireAuth>
			),
			children: [
				{ index: true, element: <HomePage /> },
				{ path: 'recordings/new', element: <NewRecordingPage /> },
				{ path: 'recordings/:id', element: <RecordingDetailPage /> },
				{ path: 'schedules', element: <SchedulesPage /> },
				{ path: 'channels', element: <ChannelsPage /> },
				{ path: 'history', element: <HistoryPage /> },
				{ path: 'settings', element: <SettingsPage /> },
				{ path: '*', element: <NotFoundPage /> },
			],
		},
	]);
}

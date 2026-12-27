import { createSession } from '../../src/auth/session';
import type { AppDatabase } from '../../src/database/client';

/** app.request() の既定のリクエスト先（http://localhost） */
export const TEST_ORIGIN = 'http://localhost';

/** ログイン済みの Cookie と、同一オリジンの Origin ヘッダーを作る */
export function authenticatedHeaders(db: AppDatabase): Record<string, string> {
	const { token } = createSession(db);
	return { Cookie: `__Host-livekeeper_session=${token}`, Origin: TEST_ORIGIN };
}

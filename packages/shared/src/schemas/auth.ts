import { z } from 'zod';

/** POST /api/v1/auth/login の入力（要件定義 §11.2、§15.2） */
export const loginRequestSchema = z.object({ password: z.string().min(1).max(1024) });

export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** POST /api/v1/auth/login と GET /api/v1/auth/session の応答 */
export type SessionResponse = {
	authenticated: true;
	/** セッションの有効期限（ISO 8601） */
	expiresAt: string;
};

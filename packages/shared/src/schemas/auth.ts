import { z } from 'zod';

/** POST /api/v1/auth/login の入力（要件定義 §11.2、§15.2） */
export const loginRequestSchema = z.object({ password: z.string().min(1).max(1024) });

export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** POST /api/v1/auth/password の要求。新しいパスワードの長さはサーバーで確かめる（12〜256 文字） */
export const changePasswordRequestSchema = z.object({
	currentPassword: z.string().min(1).max(1024),
	newPassword: z.string().min(1).max(1024),
});

export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

/** POST /api/v1/auth/recovery-code の要求 */
export const issueRecoveryCodeRequestSchema = z.object({
	currentPassword: z.string().min(1).max(1024),
});

export type IssueRecoveryCodeRequest = z.infer<typeof issueRecoveryCodeRequestSchema>;

/** POST /api/v1/auth/recovery-code の応答。平文の復旧コードはこの応答でだけ返す */
export type IssueRecoveryCodeResponse = { code: string; issuedAt: string };

/** GET /api/v1/auth/recovery-code の応答。未発行なら issuedAt は null */
export type RecoveryCodeStatusResponse = { issuedAt: string | null };

/** POST /api/v1/auth/reset-password の要求（ログイン不要） */
export const resetPasswordRequestSchema = z.object({
	recoveryCode: z.string().min(1).max(100),
	newPassword: z.string().min(1).max(1024),
});

export type ResetPasswordRequest = z.infer<typeof resetPasswordRequestSchema>;

/** POST /api/v1/auth/login と GET /api/v1/auth/session の応答 */
export type SessionResponse = {
	authenticated: true;
	/** セッションの有効期限（ISO 8601） */
	expiresAt: string;
};

/**
 * API トークンのスコープ（要件定義 §15.3）。iOS ショートカットなどには必要な最小限だけを付ける。
 * - recordings:create：録画の登録（POST /recordings）
 * - schedules:create：予約の登録（POST /schedules）
 * - recordings:read：録画の一覧・詳細（GET /recordings、GET /recordings/:id）
 * - schedules:read：予約の一覧・詳細（GET /schedules、GET /schedules/:id）
 * これ以外の API（停止・削除・設定・トークンの管理など）は API トークンでは使えない
 */
export const API_TOKEN_SCOPES = [
	'recordings:create',
	'schedules:create',
	'recordings:read',
	'schedules:read',
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

/** 有効期限の上限（日） */
export const API_TOKEN_MAX_EXPIRES_DAYS = 3650;
/** 有効期限の既定（日） */
export const API_TOKEN_DEFAULT_EXPIRES_DAYS = 365;

/** POST /api/v1/auth/tokens の入力 */
export const createApiTokenRequestSchema = z.object({
	name: z.string().trim().min(1).max(100),
	scopes: z
		.array(z.enum(API_TOKEN_SCOPES))
		.min(1)
		.refine((scopes) => new Set(scopes).size === scopes.length, 'スコープが重複しています'),
	/** 有効期限（発行からの日数）。無期限のトークンは発行しない */
	expiresInDays: z
		.number()
		.int()
		.min(1)
		.max(API_TOKEN_MAX_EXPIRES_DAYS)
		.default(API_TOKEN_DEFAULT_EXPIRES_DAYS),
});

export type CreateApiTokenRequest = z.input<typeof createApiTokenRequestSchema>;

/** API トークンの情報（平文のトークンは含めない） */
export type ApiTokenResponse = {
	id: string;
	name: string;
	scopes: ApiTokenScope[];
	createdAt: string;
	lastUsedAt: string | null;
	expiresAt: string;
	revokedAt: string | null;
};

/** 発行時だけ、平文のトークンを返す */
export type CreateApiTokenResponse = ApiTokenResponse & { token: string };

export type ApiTokenListResponse = { items: ApiTokenResponse[] };

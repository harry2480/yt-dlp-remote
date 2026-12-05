import { defineConfig } from 'drizzle-kit';

// マイグレーションの生成専用。実行時の DB パスは src/config で決める。
export default defineConfig({
	dialect: 'sqlite',
	schema: './src/database/schema.ts',
	out: './src/database/migrations',
});

import { defineConfig } from 'vitest/config';

// 単体テストは src 配下に同居させ、結合テストは test/integration に置く（docs/testing.md）
export default defineConfig({
	test: {
		passWithNoTests: true,
		projects: [
			{ test: { name: 'unit', include: ['src/**/*.test.ts'] } },
			{ test: { name: 'integration', include: ['test/integration/**/*.test.ts'] } },
		],
	},
});

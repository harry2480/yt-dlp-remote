/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
	forbidden: [
		{
			name: 'web-no-depend-on-server',
			severity: 'error',
			comment: 'apps/web は apps/server を直接 import しない（共有は packages/shared 経由）',
			from: { path: '^apps/web/' },
			to: { path: '^apps/server/' },
		},
		{
			name: 'server-no-depend-on-web',
			severity: 'error',
			comment: 'apps/server は apps/web を直接 import しない（共有は packages/shared 経由）',
			from: { path: '^apps/server/' },
			to: { path: '^apps/web/' },
		},
		{
			name: 'shared-no-depend-on-apps',
			severity: 'error',
			comment: 'packages/shared は apps 配下に依存しない',
			from: { path: '^packages/shared/' },
			to: { path: '^apps/' },
		},
		{
			name: 'no-circular',
			severity: 'error',
			comment: '循環依存を禁止する',
			from: {},
			to: { circular: true },
		},
	],
	options: {
		doNotFollow: { path: ['node_modules'] },
		exclude: { path: ['/dist/', '/node_modules/'] },
		tsPreCompilationDeps: true,
		combinedDependencies: true,
		enhancedResolveOptions: {
			exportsFields: ['exports'],
			conditionNames: ['import', 'require', 'node', 'default'],
			extensions: ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json'],
		},
	},
};

import type { ReactNode } from 'react';

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
	return (
		<header className="mb-4 flex items-center justify-between gap-2">
			<h1 className="font-bold text-xl">{title}</h1>
			{children}
		</header>
	);
}

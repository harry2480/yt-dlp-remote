import { CalendarClock, History, House, type LucideIcon, Settings } from 'lucide-react';

/** 主要画面へのナビゲーション（要件定義 §12.2） */
type NavItem = { to: string; label: string; icon: LucideIcon };

export const NAV_ITEMS: readonly NavItem[] = [
	{ to: '/', label: 'ホーム', icon: House },
	{ to: '/schedules', label: '予約', icon: CalendarClock },
	{ to: '/history', label: '履歴', icon: History },
	{ to: '/settings', label: '設定', icon: Settings },
];

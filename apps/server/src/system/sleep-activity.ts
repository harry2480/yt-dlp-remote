import { ACTIVE_RECORDING_STATUSES } from '@app/shared';
import { eq, inArray } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { recordings, schedules } from '../database/schema';
import type { SleepActivity } from './sleep-prevention';

/** スリープ防止の判定に使う、録画と予約の状況（SQLite を正本にする） */
export function sleepActivity(db: AppDatabase): SleepActivity {
	const active = db
		.select({ id: recordings.id })
		.from(recordings)
		.where(inArray(recordings.status, [...ACTIVE_RECORDING_STATUSES]))
		.limit(1)
		.get();
	const pending = db
		.select({ id: schedules.id })
		.from(schedules)
		.where(eq(schedules.status, 'scheduled'))
		.limit(1)
		.get();
	return { hasActiveRecordings: active !== undefined, hasPendingSchedules: pending !== undefined };
}

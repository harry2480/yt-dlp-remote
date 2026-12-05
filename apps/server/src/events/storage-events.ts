import type { ServerEvent } from '@app/shared';
import type { CapacityStatus } from '../storage/capacity';

/** 容量不足を SSE で知らせるイベント（§14.1 system.storage_warning） */
export function storageWarningEvent(status: CapacityStatus): ServerEvent {
	return {
		type: 'system.storage_warning',
		data: {
			freeBytes: status.freeBytes,
			minimumFreeBytes: status.minimumFreeBytes,
			requiredBytes: status.requiredBytes,
		},
	};
}

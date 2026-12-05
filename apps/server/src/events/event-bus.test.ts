import type { ServerEvent } from '@app/shared';
import { describe, expect, it } from 'vitest';
import { createEventBus } from './event-bus';
import { recordingStatusEvent } from './recording-events';

const EVENT: ServerEvent = {
	type: 'system.status',
	data: { serverTime: '2026-12-05T00:00:00.000Z' },
};

describe('createEventBus', () => {
	it('購読者へイベントを渡し、購読をやめると渡さない', () => {
		const bus = createEventBus();
		const received: ServerEvent[] = [];
		const unsubscribe = bus.subscribe((event) => received.push(event));
		bus.publish(EVENT);
		expect(bus.subscriberCount()).toBe(1);
		unsubscribe();
		bus.publish(EVENT);
		expect(received).toEqual([EVENT]);
		expect(bus.subscriberCount()).toBe(0);
	});

	it('購読者がいない間のイベントを保持しない', () => {
		const bus = createEventBus();
		bus.publish(EVENT);
		const received: ServerEvent[] = [];
		bus.subscribe((event) => received.push(event));
		expect(received).toEqual([]);
	});

	it('購読者の例外を発行元へ伝えず、他の購読者には渡す', () => {
		const errors: unknown[] = [];
		const bus = createEventBus({ onListenerError: (error) => errors.push(error) });
		const received: ServerEvent[] = [];
		bus.subscribe(() => {
			throw new Error('boom');
		});
		bus.subscribe((event) => received.push(event));
		expect(() => bus.publish(EVENT)).not.toThrow();
		expect(received).toEqual([EVENT]);
		expect(errors).toHaveLength(1);
	});
});

describe('recordingStatusEvent', () => {
	it.each([
		['queued', 'recording.created'],
		['recording', 'recording.started'],
		['stopping', 'recording.stopping'],
		['retrying', 'recording.retrying'],
		['completed', 'recording.completed'],
		['partial', 'recording.completed'],
		['cancelled', 'recording.completed'],
		['failed', 'recording.failed'],
		['interrupted', 'recording.failed'],
		['missed', 'recording.failed'],
	] as const)('%s は %s として通知する', (status, type) => {
		expect(recordingStatusEvent('r1', status)).toEqual({
			type,
			data: { recordingId: 'r1', status },
		});
	});

	it.each(['waiting', 'starting', 'processing'] as const)('%s は通知しない', (status) => {
		expect(recordingStatusEvent('r1', status)).toBeNull();
	});
});

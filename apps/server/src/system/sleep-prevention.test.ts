import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
	createSleepPreventer,
	type PowerSource,
	parsePowerSource,
	type SleepActivity,
	type SleepPolicy,
	shouldPreventSleep,
} from './sleep-prevention';

const AC: PowerSource = { onBattery: false, batteryPercent: 100 };
const BATTERY: PowerSource = { onBattery: true, batteryPercent: 80 };
const UNKNOWN: PowerSource = { onBattery: null, batteryPercent: null };
const IDLE: SleepActivity = { hasActiveRecordings: false, hasPendingSchedules: false };
const RECORDING: SleepActivity = { hasActiveRecordings: true, hasPendingSchedules: false };
const SCHEDULED: SleepActivity = { hasActiveRecordings: false, hasPendingSchedules: true };

function policy(mode: SleepPolicy['mode'], preventOnBattery = false): SleepPolicy {
	return { mode, preventOnBattery };
}

describe('shouldPreventSleep', () => {
	it.each([
		['never', IDLE, false],
		['never', RECORDING, false],
		['always', IDLE, true],
		['recording_only', IDLE, false],
		['recording_only', SCHEDULED, false],
		['recording_only', RECORDING, true],
		['scheduled_or_recording', IDLE, false],
		['scheduled_or_recording', SCHEDULED, true],
		['scheduled_or_recording', RECORDING, true],
	] as const)('AC 電源で %s・%o なら %s', (mode, activity, expected) => {
		expect(shouldPreventSleep(policy(mode), AC, activity)).toBe(expected);
	});

	it('バッテリー駆動中は、既定では録画中でも防がない', () => {
		expect(shouldPreventSleep(policy('always'), BATTERY, RECORDING)).toBe(false);
	});

	it('バッテリー駆動中も防ぐ設定なら、モードに従う', () => {
		expect(shouldPreventSleep(policy('recording_only', true), BATTERY, RECORDING)).toBe(true);
		expect(shouldPreventSleep(policy('recording_only', true), BATTERY, IDLE)).toBe(false);
	});

	it('電源を調べられないときは AC とみなす', () => {
		expect(shouldPreventSleep(policy('always'), UNKNOWN, IDLE)).toBe(true);
	});
});

describe('parsePowerSource', () => {
	it('バッテリー駆動と残量を読む', () => {
		const output =
			"Now drawing from 'Battery Power'\n -InternalBattery-0 (id=4653155)\t85%; discharging; 5:12 remaining present: true\n";
		expect(parsePowerSource(output)).toEqual({ onBattery: true, batteryPercent: 85 });
	});

	it('AC 電源を読む。バッテリーの無い機種は残量 null', () => {
		expect(parsePowerSource("Now drawing from 'AC Power'\n")).toEqual({
			onBattery: false,
			batteryPercent: null,
		});
		expect(
			parsePowerSource(
				"Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining\n",
			),
		).toEqual({ onBattery: false, batteryPercent: 100 });
	});

	it('想定外の出力なら不明にする', () => {
		expect(parsePowerSource('')).toEqual(UNKNOWN);
	});

	it('UPS からの給電（停電中）はバッテリー駆動として扱う', () => {
		expect(parsePowerSource("Now drawing from 'UPS Power'\n").onBattery).toBe(true);
	});
});

class FakeProcess extends EventEmitter {
	pid = 4242;
	killed = false;
	kill = vi.fn(() => {
		this.killed = true;
		return true;
	});
}

function setup(options: { mode?: SleepPolicy['mode']; power?: PowerSource } = {}) {
	let power = options.power ?? AC;
	let activity: SleepActivity = IDLE;
	const processes: FakeProcess[] = [];
	const logger = { info: vi.fn(), warn: vi.fn() };
	const preventer = createSleepPreventer({
		policy: policy(options.mode ?? 'recording_only'),
		activity: () => activity,
		readPowerSource: async () => power,
		startCaffeinate: () => {
			const child = new FakeProcess();
			processes.push(child);
			// 実際のプロセスと同じく、起動できたら spawn を知らせる
			queueMicrotask(() => child.emit('spawn'));
			return child as unknown as ReturnType<
				NonNullable<Parameters<typeof createSleepPreventer>[0]['startCaffeinate']>
			>;
		},
		logger,
	});
	return {
		preventer,
		processes,
		logger,
		setActivity: (value: SleepActivity) => {
			activity = value;
		},
		setPower: (value: PowerSource) => {
			power = value;
		},
	};
}

describe('createSleepPreventer', () => {
	it('録画が始まったら caffeinate を起動し、終わったら止める', async () => {
		const t = setup();
		await t.preventer.update();
		expect(t.processes).toHaveLength(0);

		t.setActivity(RECORDING);
		await t.preventer.update();
		expect(t.processes).toHaveLength(1);
		expect(t.preventer.status()).toMatchObject({ active: true, mode: 'recording_only' });

		// 状況が変わらなければ二重に起動しない
		await t.preventer.update();
		expect(t.processes).toHaveLength(1);

		t.setActivity(IDLE);
		await t.preventer.update();
		expect(t.processes[0]?.kill).toHaveBeenCalledWith('SIGTERM');
		expect(t.preventer.status().active).toBe(false);
	});

	it('バッテリー駆動に変わったら止め、AC に戻ったら起動し直す', async () => {
		const t = setup({ mode: 'always' });
		await t.preventer.update();
		expect(t.processes).toHaveLength(1);

		t.setPower(BATTERY);
		await t.preventer.update();
		expect(t.processes[0]?.killed).toBe(true);
		expect(t.preventer.status()).toMatchObject({
			active: false,
			onBattery: true,
			batteryPercent: 80,
		});

		t.setPower(AC);
		await t.preventer.update();
		expect(t.processes).toHaveLength(2);
	});

	it('caffeinate が自分で終わったら、次の確認で起動し直す', async () => {
		const t = setup({ mode: 'always' });
		await t.preventer.update();
		t.processes[0]?.emit('exit', 1);
		expect(t.preventer.status().active).toBe(false);
		await t.preventer.update();
		expect(t.processes).toHaveLength(2);
	});

	it('起動・停止を知らせる', async () => {
		const onChange = vi.fn();
		let activity: SleepActivity = RECORDING;
		const children: FakeProcess[] = [];
		const preventer = createSleepPreventer({
			policy: policy('recording_only'),
			activity: () => activity,
			readPowerSource: async () => AC,
			startCaffeinate: () => {
				const child = new FakeProcess();
				children.push(child);
				queueMicrotask(() => child.emit('spawn'));
				return child as never;
			},
			logger: { info: vi.fn(), warn: vi.fn() },
			onChange,
		});
		await preventer.update();
		await Promise.resolve();
		expect(onChange).toHaveBeenCalledTimes(1);
		activity = IDLE;
		await preventer.update();
		expect(onChange).toHaveBeenCalledTimes(2);
	});

	it('起動できない状態が続いても、警告は 1 回だけ残す', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const preventer = createSleepPreventer({
			policy: policy('always'),
			activity: () => IDLE,
			readPowerSource: async () => AC,
			startCaffeinate: () => {
				const child = new FakeProcess();
				queueMicrotask(() => child.emit('error', new Error('spawn EACCES')));
				return child as never;
			},
			logger,
		});
		for (let i = 0; i < 3; i += 1) {
			await preventer.update();
			await Promise.resolve();
			expect(preventer.status().active).toBe(false);
		}
		expect(logger.warn).toHaveBeenCalledTimes(1);
	});

	it('起動に失敗しても例外にせず、警告を残す', async () => {
		const logger = { info: vi.fn(), warn: vi.fn() };
		const preventer = createSleepPreventer({
			policy: policy('always'),
			activity: () => IDLE,
			readPowerSource: async () => AC,
			startCaffeinate: () => {
				throw new Error('spawn ENOENT');
			},
			logger,
		});
		await preventer.update();
		expect(preventer.status().active).toBe(false);
		expect(logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({ errorCode: 'CAFFEINATE_START_FAILED' }),
			expect.any(String),
		);
	});

	it('停止すると caffeinate を止め、以後は起動しない', async () => {
		const t = setup({ mode: 'always' });
		await t.preventer.update();
		t.preventer.stop();
		expect(t.processes[0]?.killed).toBe(true);
		await t.preventer.update();
		expect(t.processes).toHaveLength(1);
	});

	it('確認の途中で状況が変われば、終わってからもう一度確かめる', async () => {
		const t = setup();
		t.setActivity(RECORDING);
		const first = t.preventer.update();
		t.setActivity(IDLE);
		const second = t.preventer.update();
		await Promise.all([first, second]);
		// 最後の状況（録画なし）に合っている
		expect(t.preventer.status().active).toBe(false);
	});
});

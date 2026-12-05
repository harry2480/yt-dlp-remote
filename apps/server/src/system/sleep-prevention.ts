import { type ChildProcess, execFile, spawn } from 'node:child_process';
import type { SLEEP_PREVENTION_MODES } from '@app/shared';
import { inheritedEnv } from '../recording/engine';

/**
 * caffeinate によるスリープ防止（要件定義 §16.2）。
 * アイドルスリープだけを防ぎ（-i）、ディスプレイの消灯は許す。
 * caffeinate には -w でサーバーの PID を渡し、サーバーが落ちたら caffeinate も終わるようにする。
 */

export type SleepPreventionMode = (typeof SLEEP_PREVENTION_MODES)[number];

export const CAFFEINATE_PATH = '/usr/bin/caffeinate';
const PMSET_PATH = '/usr/bin/pmset';

export type PowerSource = {
	/** バッテリーで動いているか。調べられなければ null */
	onBattery: boolean | null;
	/** バッテリー残量（%）。バッテリーが無い・調べられなければ null */
	batteryPercent: number | null;
};

export type SleepActivity = {
	/** 未終了の録画（待機・録画・ファイル処理中など）があるか */
	hasActiveRecordings: boolean;
	/** 実行を待つ予約があるか */
	hasPendingSchedules: boolean;
};

export type SleepPolicy = {
	mode: SleepPreventionMode;
	/** バッテリー駆動中もスリープを防ぐか（既定 false、§16.2） */
	preventOnBattery: boolean;
};

/** スリープを防ぐべきか */
export function shouldPreventSleep(
	policy: SleepPolicy,
	power: PowerSource,
	activity: SleepActivity,
): boolean {
	// 電源を調べられないときは AC とみなす（デスクトップ機や pmset の失敗）
	if (power.onBattery === true && !policy.preventOnBattery) return false;
	switch (policy.mode) {
		case 'never':
			return false;
		case 'always':
			return true;
		case 'recording_only':
			return activity.hasActiveRecordings;
		case 'scheduled_or_recording':
			return activity.hasActiveRecordings || activity.hasPendingSchedules;
	}
}

/**
 * `pmset -g batt` の出力から電源を読む。
 * 例: "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234)\t85%; discharging; ..."
 */
export function parsePowerSource(output: string): PowerSource {
	const source = /drawing from '([^']+)'/.exec(output)?.[1];
	const onBattery =
		// UPS からの給電（停電中）もバッテリー駆動として扱う（§16.2 バッテリー駆動時は原則防がない）
		source === 'Battery Power' || source === 'UPS Power'
			? true
			: source === 'AC Power'
				? false
				: null;
	const percent = /\t(\d{1,3})%;/.exec(output)?.[1];
	const batteryPercent = percent === undefined ? null : Math.min(100, Number(percent));
	return { onBattery, batteryPercent };
}

type ReadPowerSource = () => Promise<PowerSource>;

/** pmset で電源を読む。調べられなければ不明（null）を返す */
export const readPowerSourceWithPmset: ReadPowerSource = () =>
	new Promise((resolve) => {
		execFile(
			PMSET_PATH,
			['-g', 'batt'],
			{ env: { ...inheritedEnv(), LC_ALL: 'C' }, timeout: 5_000, shell: false },
			(error, stdout) =>
				resolve(error ? { onBattery: null, batteryPercent: null } : parsePowerSource(stdout)),
		);
	});

/** caffeinate を起動する。起動したプロセスを返す（テストでは差し替える） */
type StartCaffeinate = () => Pick<ChildProcess, 'kill' | 'once' | 'pid'>;

const startCaffeinateProcess: StartCaffeinate = () =>
	spawn(CAFFEINATE_PATH, ['-i', '-w', String(process.pid)], {
		shell: false,
		stdio: 'ignore',
		env: inheritedEnv(),
	});

type SleepPreventionStatus = PowerSource & {
	mode: SleepPreventionMode;
	preventOnBattery: boolean;
	/** caffeinate が動いているか */
	active: boolean;
};

type Logger = {
	info: (object: object, message: string) => void;
	warn: (object: object, message: string) => void;
};

/**
 * 電源と録画・予約の状況から、caffeinate の起動・停止を切り替える。
 * 状況は intervalMs ごとと、update() を呼んだときに確かめる
 */
export function createSleepPreventer(options: {
	policy: SleepPolicy;
	activity: () => SleepActivity;
	readPowerSource?: ReadPowerSource;
	startCaffeinate?: StartCaffeinate;
	intervalMs?: number;
	logger: Logger;
	/** caffeinate を起動・停止したとき（画面に状態を取り直させる） */
	onChange?: () => void;
}) {
	const readPower = options.readPowerSource ?? readPowerSourceWithPmset;
	const startCaffeinate = options.startCaffeinate ?? startCaffeinateProcess;
	const intervalMs = options.intervalMs ?? 15_000;
	let child: ReturnType<StartCaffeinate> | null = null;
	let power: PowerSource = { onBattery: null, batteryPercent: null };
	let timer: NodeJS.Timeout | undefined;
	let running: Promise<void> | null = null;
	let again = false;
	let stopped = false;
	/** 起動の失敗が続いている間は、警告を 1 回だけ残す（確認のたびにログを増やさない） */
	let startFailureLogged = false;

	function startFailed(error: unknown) {
		if (startFailureLogged) return;
		startFailureLogged = true;
		options.logger.warn(
			{ err: error, errorCode: 'CAFFEINATE_START_FAILED' },
			'スリープ防止（caffeinate）を開始できませんでした',
		);
	}

	function startChild() {
		let started: ReturnType<StartCaffeinate>;
		try {
			started = startCaffeinate();
		} catch (error) {
			startFailed(error);
			return;
		}
		child = started;
		let spawned = false;
		const onGone = () => {
			// 自分で止めたのでなければ、次の確認で起動し直す
			if (child !== started) return;
			child = null;
			options.onChange?.();
		};
		started.once('spawn', () => {
			spawned = true;
			startFailureLogged = false;
			options.logger.info({ pid: started.pid }, 'スリープ防止を開始しました');
			options.onChange?.();
		});
		started.once('exit', onGone);
		started.once('error', (error: Error) => {
			onGone();
			if (!spawned) {
				startFailed(error);
				return;
			}
			options.logger.warn(
				{ err: error, errorCode: 'CAFFEINATE_ERROR' },
				'スリープ防止（caffeinate）でエラーが起きました',
			);
		});
	}

	function stopChild() {
		const current = child;
		if (!current) return;
		child = null;
		current.kill('SIGTERM');
		options.logger.info({}, 'スリープ防止を終了しました');
		options.onChange?.();
	}

	async function evaluate() {
		power = await readPower();
		if (stopped) return;
		const prevent = shouldPreventSleep(options.policy, power, options.activity());
		if (prevent && !child) startChild();
		if (!prevent && child) stopChild();
	}

	/** 状況を確かめ直す。確認中に呼ばれたら、終わってからもう一度確かめる */
	function update(): Promise<void> {
		if (stopped) return Promise.resolve();
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			do {
				again = false;
				try {
					await evaluate();
				} catch (error) {
					options.logger.warn(
						{ err: error, errorCode: 'SLEEP_PREVENTION_CHECK_FAILED' },
						'スリープ防止の状態を確かめられませんでした',
					);
				}
			} while (again && !stopped);
			running = null;
		})();
		return running;
	}

	return {
		start() {
			stopped = false;
			void update();
			timer = setInterval(() => void update(), intervalMs);
			timer.unref?.();
		},
		/** サーバーの停止時に caffeinate を止める */
		stop() {
			stopped = true;
			if (timer) clearInterval(timer);
			timer = undefined;
			stopChild();
		},
		update,
		status(): SleepPreventionStatus {
			return {
				...power,
				mode: options.policy.mode,
				preventOnBattery: options.policy.preventOnBattery,
				active: child !== null,
			};
		},
	};
}

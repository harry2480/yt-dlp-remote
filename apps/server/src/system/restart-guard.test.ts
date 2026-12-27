import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	checkRestartGuard,
	decideRestart,
	parseRestartHistory,
	RESTART_GUARD_LIMITS,
	recordCleanExit,
} from './restart-guard';

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-06T00:30:00.000Z');

describe('decideRestart（再起動ループの抑制、§16.1）', () => {
	it('記録が無ければ起動し、今回の起動を記録する', () => {
		expect(decideRestart({ previousStarts: [], now: NOW })).toEqual({
			action: 'start',
			history: [NOW],
		});
	});

	it('10 分以内の異常終了が 4 回までなら起動する', () => {
		const starts = [NOW - 8 * MINUTE, NOW - 6 * MINUTE, NOW - 4 * MINUTE, NOW - 2 * MINUTE];
		const decision = decideRestart({ previousStarts: starts, now: NOW });
		expect(decision.action).toBe('start');
		expect(decision.history).toEqual([...starts, NOW]);
	});

	it('10 分以内に異常終了が 5 回あれば起動をやめ、記録を消す', () => {
		const starts = [0, 1, 2, 3, 4].map((i) => NOW - (9 - i * 2) * MINUTE);
		expect(decideRestart({ previousStarts: starts, now: NOW })).toEqual({
			action: 'stop',
			abnormalExits: 5,
			history: [],
		});
	});

	it('ThrottleInterval（30 秒）ごとに異常終了を繰り返すと、6 回目の起動でやめる', () => {
		let history: number[] = [];
		const actions: string[] = [];
		for (let i = 0; i < 6; i++) {
			const decision = decideRestart({ previousStarts: history, now: NOW + i * 30_000 });
			actions.push(decision.action);
			history = decision.history;
		}
		expect(actions).toEqual(['start', 'start', 'start', 'start', 'start', 'stop']);
	});

	it('10 分より前の記録は数えずに捨てる', () => {
		const old = [NOW - 30 * MINUTE, NOW - 20 * MINUTE, NOW - 11 * MINUTE, NOW - 10 * MINUTE];
		const recent = [NOW - 3 * MINUTE];
		const decision = decideRestart({ previousStarts: [...old, ...recent], now: NOW });
		expect(decision).toEqual({ action: 'start', history: [...recent, NOW] });
	});

	it('未来の日時の記録（時計が戻った場合）は数えない', () => {
		const future = [1, 2, 3, 4, 5].map((i) => NOW + i * MINUTE);
		expect(decideRestart({ previousStarts: future, now: NOW })).toEqual({
			action: 'start',
			history: [NOW],
		});
	});

	it('期間と回数は既定で 10 分・5 回', () => {
		expect(RESTART_GUARD_LIMITS).toEqual({ windowMinutes: 10, maxAbnormalExits: 5 });
	});
});

describe('parseRestartHistory', () => {
	it('ISO 8601 の日時の配列を読む', () => {
		expect(parseRestartHistory('{"starts":["2026-12-06T00:30:00.000Z"]}')).toEqual([NOW]);
	});

	it.each([
		['JSON でない', 'not json'],
		['オブジェクトでない', '[]'],
		['starts が配列でない', '{"starts":"x"}'],
		['日時でない値', '{"starts":["yesterday"]}'],
		['文字列でない値', '{"starts":[1]}'],
	])('%s場合は null', (_label, text) => {
		expect(parseRestartHistory(text)).toBeNull();
	});
});

describe('checkRestartGuard / recordCleanExit（状態ファイル）', () => {
	let directory: string;
	beforeEach(() => {
		directory = mkdtempSync(path.join(os.tmpdir(), 'livekeeper-restart-guard-'));
	});
	afterEach(() => {
		rmSync(directory, { recursive: true, force: true });
	});

	const file = () => path.join(directory, 'runtime', 'restart-history.json');
	const runtime = () => path.join(directory, 'runtime');

	it('起動を記録し、所有者だけが読めるファイルにする', () => {
		const decision = checkRestartGuard(runtime(), new Date(NOW));
		expect(decision).toMatchObject({ action: 'start', corrupt: false });
		expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({
			starts: ['2026-12-06T00:30:00.000Z'],
		});
		expect(statSync(file()).mode & 0o777).toBe(0o600);
		expect(statSync(runtime()).mode & 0o777).toBe(0o700);
	});

	it('正常に停止せずに 5 回起動したあとの起動はやめ、記録を消す', () => {
		for (let i = 0; i < 5; i++) {
			expect(checkRestartGuard(runtime(), new Date(NOW + i * 30_000)).action).toBe('start');
		}
		const decision = checkRestartGuard(runtime(), new Date(NOW + 5 * 30_000));
		expect(decision).toMatchObject({ action: 'stop', abnormalExits: 5 });
		expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ starts: [] });
		// 起動をやめた後に利用者が起動し直したときは、通常どおり起動する
		expect(checkRestartGuard(runtime(), new Date(NOW + 6 * 30_000)).action).toBe('start');
	});

	it('正常に停止すれば数え直す', () => {
		for (let i = 0; i < 4; i++) checkRestartGuard(runtime(), new Date(NOW + i * 30_000));
		recordCleanExit(runtime());
		for (let i = 4; i < 9; i++) {
			expect(checkRestartGuard(runtime(), new Date(NOW + i * 30_000)).action).toBe('start');
		}
	});

	it('記録が壊れていれば空として扱い、corrupt を返す', () => {
		checkRestartGuard(runtime(), new Date(NOW));
		writeFileSync(file(), '{broken');
		const decision = checkRestartGuard(runtime(), new Date(NOW));
		expect(decision).toMatchObject({ action: 'start', corrupt: true, history: [NOW] });
	});
});

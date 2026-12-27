import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	cleanupLogs,
	createLogDestination,
	createRotatingFile,
	resolveLogDirectories,
} from './log-files';
import { categoryLogger, createLogger } from './logger';

describe('ログファイル', () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), 'livekeeper-logs-'));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	describe('resolveLogDirectories', () => {
		it('既定は ~/Library/Logs、LIVEKEEPER_DATA_DIR を指定したらその下、LIVEKEEPER_LOG_DIR が最優先', () => {
			expect(resolveLogDirectories({}, '/Users/me').root).toBe('/Users/me/Library/Logs/LiveKeeper');
			expect(
				resolveLogDirectories({ LIVEKEEPER_DATA_DIR: '/tmp/data' }, '/Users/me').recordings,
			).toBe('/tmp/data/logs/recordings');
			expect(
				resolveLogDirectories({ LIVEKEEPER_DATA_DIR: '/tmp/data', LIVEKEEPER_LOG_DIR: '/tmp/l' })
					.application,
			).toBe('/tmp/l/application');
		});
	});

	describe('createRotatingFile', () => {
		it('サイズの上限を超えたら番号を付けて分割し、日付が変われば新しいファイルにする', () => {
			let now = new Date('2026-12-05T10:00:00Z');
			const writer = createRotatingFile({
				directory: dir,
				prefix: 'app',
				maxFileBytes: 100,
				now: () => now,
			});
			const line = `${'x'.repeat(39)}\n`; // 40 バイト
			for (let i = 0; i < 5; i += 1) writer.write(line);
			now = new Date('2026-12-06T00:00:01Z');
			writer.write(line);
			writer.close();

			expect(readdirSync(dir).sort()).toEqual([
				'app-2026-12-05.1.log',
				'app-2026-12-05.2.log',
				'app-2026-12-05.log',
				'app-2026-12-06.log',
			]);
			for (const name of readdirSync(dir)) {
				expect(statSync(path.join(dir, name)).size).toBeLessThanOrEqual(100);
				expect(statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
			}
		});

		it('再起動したら、上限に達していないその日のファイルに追記する', () => {
			const now = () => new Date('2026-12-05T10:00:00Z');
			writeFileSync(path.join(dir, 'app-2026-12-05.log'), 'x'.repeat(100));
			writeFileSync(path.join(dir, 'app-2026-12-05.1.log'), 'y'.repeat(10));
			const writer = createRotatingFile({ directory: dir, prefix: 'app', maxFileBytes: 100, now });
			writer.write('z\n');
			writer.close();
			expect(readFileSync(path.join(dir, 'app-2026-12-05.1.log'), 'utf8')).toBe(
				`${'y'.repeat(10)}z\n`,
			);
		});
	});

	it('再起動したら、その日のいちばん大きい番号のファイルに書く（上限の手前で分割したファイルに戻らない）', () => {
		const now = () => new Date('2026-12-05T10:00:00Z');
		writeFileSync(path.join(dir, 'app-2026-12-05.log'), 'x'.repeat(90));
		writeFileSync(path.join(dir, 'app-2026-12-05.1.log'), 'y'.repeat(95));
		writeFileSync(path.join(dir, 'app-2026-12-05.2.log'), 'z'.repeat(10));
		const writer = createRotatingFile({ directory: dir, prefix: 'app', maxFileBytes: 100, now });
		writer.write('new\n');
		writer.close();
		expect(readFileSync(path.join(dir, 'app-2026-12-05.2.log'), 'utf8')).toBe(
			`${'z'.repeat(10)}new\n`,
		);
		expect(statSync(path.join(dir, 'app-2026-12-05.log')).size).toBe(90);
	});

	it('ファイルを開けなかった後も、開けるようになれば書き続ける', () => {
		const target = path.join(dir, 'logs');
		writeFileSync(target, '');
		const writer = createRotatingFile({ directory: target, prefix: 'app' });
		expect(() => writer.write('a\n')).toThrow();
		rmSync(target);
		writer.write('b\n');
		writer.close();
		expect(readdirSync(target)).toHaveLength(1);
	});

	describe('cleanupLogs', () => {
		function put(name: string, bytes = 10) {
			writeFileSync(path.join(dir, name), 'x'.repeat(bytes));
		}

		it('保存期間（14 日）を過ぎたログだけを消し、ほかのファイルは残す', () => {
			put('app-2026-11-20.log');
			put('app-2026-11-21.1.log');
			put('app-2026-11-22.log');
			put('recording-2026-12-05.log');
			put('notes.txt');
			const removed = cleanupLogs({
				directory: dir,
				retentionDays: 14,
				now: new Date('2026-12-05T12:00:00Z'),
			});
			// 12/5 を含めて 14 日分（11/22〜12/5）を残す
			expect(removed.sort()).toEqual(['app-2026-11-20.log', 'app-2026-11-21.1.log']);
			expect(readdirSync(dir).sort()).toEqual([
				'app-2026-11-22.log',
				'notes.txt',
				'recording-2026-12-05.log',
			]);
		});

		it('合計サイズの上限を超えたら古い順に消し、いま書いているファイルは残す', () => {
			put('recording-2026-12-03.log', 100);
			put('recording-2026-12-04.log', 100);
			put('recording-2026-12-05.log', 100);
			put('recording-2026-12-05.1.log', 100);
			const removed = cleanupLogs({
				directory: dir,
				retentionDays: 14,
				maxTotalBytes: 250,
				keep: [path.join(dir, 'recording-2026-12-03.log')],
				now: new Date('2026-12-05T12:00:00Z'),
			});
			expect(removed).toEqual(['recording-2026-12-04.log', 'recording-2026-12-05.log']);
		});
	});

	describe('createLogDestination', () => {
		it('録画ログとそれ以外を別のディレクトリに書き、マスキングされた行を残す', () => {
			const directories = resolveLogDirectories({ LIVEKEEPER_LOG_DIR: dir });
			const destination = createLogDestination({
				directories,
				retentionDays: 14,
				now: () => new Date('2026-12-05T10:00:00Z'),
			});
			const logger = createLogger({ destination });
			categoryLogger(logger, 'recording', { recordingId: 'r1' }).info('録画を開始しました');
			categoryLogger(logger, 'app').info({ password: 'secret-value' }, '起動しました');
			destination.close();

			const recording = readFileSync(
				path.join(directories.recordings, 'recording-2026-12-05.log'),
				'utf8',
			);
			const app = readFileSync(path.join(directories.application, 'app-2026-12-05.log'), 'utf8');
			expect(recording).toContain('録画を開始しました');
			expect(recording).not.toContain('起動しました');
			expect(app).toContain('起動しました');
			expect(app).not.toContain('secret-value');
		});

		it('書けない場所でも例外を投げず、ログを呼んだ処理を止めない', () => {
			const blocked = path.join(dir, 'blocked');
			writeFileSync(blocked, '');
			const destination = createLogDestination({
				directories: resolveLogDirectories({ LIVEKEEPER_LOG_DIR: blocked }),
				retentionDays: 14,
			});
			const logger = createLogger({ destination });
			expect(() => logger.info('書けない')).not.toThrow();
			destination.close();
		});

		it('保存期間が決まるまで（null の間）は片付けない', () => {
			const directories = resolveLogDirectories({ LIVEKEEPER_LOG_DIR: dir });
			mkdirSync(directories.application, { recursive: true });
			writeFileSync(path.join(directories.application, 'app-2026-10-01.log'), 'old');
			const destination = createLogDestination({
				directories,
				retentionDays: null,
				maxTotalBytes: 1,
				now: () => new Date('2026-12-05T10:00:00Z'),
			});
			createLogger({ destination }).info('起動');
			expect(readdirSync(directories.application)).toContain('app-2026-10-01.log');
			destination.setRetentionDays(30);
			expect(readdirSync(directories.application)).not.toContain('app-2026-10-01.log');
			destination.close();
		});

		it('保存期間を後から変えると、すぐに片付ける', () => {
			const directories = resolveLogDirectories({ LIVEKEEPER_LOG_DIR: dir });
			mkdirSync(directories.application, { recursive: true });
			writeFileSync(path.join(directories.application, 'app-2026-12-01.log'), 'old');
			const destination = createLogDestination({
				directories,
				retentionDays: 14,
				now: () => new Date('2026-12-05T10:00:00Z'),
			});
			expect(readdirSync(directories.application)).toContain('app-2026-12-01.log');
			destination.setRetentionDays(3);
			expect(readdirSync(directories.application)).not.toContain('app-2026-12-01.log');
			destination.close();
		});
	});
});

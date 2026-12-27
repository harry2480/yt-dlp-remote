import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	statSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * ログファイルの書き出しとローテーション（要件定義 §23.3）。
 * - 日付（UTC）ごとにファイルを分け、サイズの上限を超えたら番号を付けて分割する
 * - 保存期間（既定 14 日）を過ぎたファイルと、ディレクトリの合計サイズの上限を超えた古いファイルを消す
 * - 録画ログ（category: recording）は recordings/、それ以外は application/ に書く
 */

/** 1 ファイルの上限 */
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** ディレクトリごとの合計の上限。録画ログを無制限に溜めない */
const DEFAULT_MAX_TOTAL_BYTES = 500 * 1024 * 1024;

const LOG_FILE_PATTERN = /^(app|recording)-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/;

type LogDirectories = { root: string; application: string; recordings: string };

/** ログの置き場所。LIVEKEEPER_LOG_DIR で変えられる。LIVEKEEPER_DATA_DIR を指定したときはその下に置く（検証用） */
export function resolveLogDirectories(
	env: NodeJS.ProcessEnv = process.env,
	home = os.homedir(),
): LogDirectories {
	const root = env.LIVEKEEPER_LOG_DIR
		? path.resolve(env.LIVEKEEPER_LOG_DIR)
		: env.LIVEKEEPER_DATA_DIR
			? path.join(path.resolve(env.LIVEKEEPER_DATA_DIR), 'logs')
			: path.join(home, 'Library', 'Logs', 'LiveKeeper');
	return {
		root,
		application: path.join(root, 'application'),
		recordings: path.join(root, 'recordings'),
	};
}

function utcDate(date: Date): string {
	return date.toISOString().slice(0, 10);
}

type FileWriter = {
	write(line: string): void;
	/** いま書いているファイル（片付けの対象から外す） */
	currentFile(): string | null;
	close(): void;
};

/** 日付とサイズで分割しながら追記する */
export function createRotatingFile(options: {
	directory: string;
	prefix: 'app' | 'recording';
	maxFileBytes?: number;
	now?: () => Date;
	/** ファイルを切り替えたとき（片付けのきっかけにする） */
	onRotate?: () => void;
}): FileWriter {
	const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const now = options.now ?? (() => new Date());
	let fd: number | null = null;
	let file: string | null = null;
	let date = '';
	let size = 0;

	function fileName(day: string, index: number): string {
		return path.join(
			options.directory,
			`${options.prefix}-${day}${index === 0 ? '' : `.${index}`}.log`,
		);
	}

	/** その日のファイルのうち、いちばん大きい番号。無ければ null */
	function lastPart(day: string): number | null {
		if (!existsSync(options.directory)) return null;
		const pattern = new RegExp(`^${options.prefix}-${day}(?:\\.(\\d+))?\\.log$`);
		let last: number | null = null;
		for (const name of readdirSync(options.directory)) {
			const match = pattern.exec(name);
			if (match) last = Math.max(last ?? 0, Number(match[1] ?? 0));
		}
		return last;
	}

	function closeCurrent() {
		if (fd === null) return;
		// 先に null にする。閉じた番号を残すと、OS が再利用した別のファイル（DB など）を後で閉じてしまう
		const old = fd;
		fd = null;
		file = null;
		closeSync(old);
	}

	/**
	 * その日のファイルを開く。新しい行は常にいちばん大きい番号のファイルに書く（再起動後も時系列を保つ）。
	 * next が true なら、いまのファイルに入らないので次の番号へ進む
	 */
	function open(day: string, next: boolean) {
		closeCurrent();
		mkdirSync(options.directory, { recursive: true, mode: 0o700 });
		let part = lastPart(day) ?? 0;
		const target = fileName(day, part);
		if (next || (existsSync(target) && statSync(target).size >= maxBytes)) part += 1;
		const opened = openSync(fileName(day, part), 'a', 0o600);
		fd = opened;
		file = fileName(day, part);
		size = fstatSync(opened).size;
		date = day;
	}

	return {
		write(line) {
			const day = utcDate(now());
			const bytes = Buffer.byteLength(line);
			if (fd === null || day !== date) {
				open(day, false);
				options.onRotate?.();
			} else if (size > 0 && size + bytes > maxBytes) {
				open(day, true);
				options.onRotate?.();
			}
			if (fd === null) return;
			writeSync(fd, line);
			size += bytes;
		},
		currentFile: () => file,
		close: closeCurrent,
	};
}

/**
 * 古いログを消す。このアプリのログの名前のファイルだけを対象にし、いま書いているファイルは消さない。
 * 消したファイル名を返す
 */
export function cleanupLogs(options: {
	directory: string;
	retentionDays: number;
	maxTotalBytes?: number;
	keep?: (string | null)[];
	now?: Date;
}): string[] {
	if (!existsSync(options.directory)) return [];
	const now = options.now ?? new Date();
	const maxTotal = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
	const keep = new Set(options.keep?.filter((file): file is string => file !== null));
	// 保存期間：その日を含めて retentionDays 日分を残す
	const oldestKept = utcDate(new Date(now.getTime() - (options.retentionDays - 1) * 86_400_000));

	const files = readdirSync(options.directory)
		.map((name) => {
			const match = LOG_FILE_PATTERN.exec(name);
			if (!match) return null;
			const file = path.join(options.directory, name);
			return {
				name,
				file,
				date: match[2] ?? '',
				part: Number(match[3] ?? 0),
				size: statSync(file).size,
			};
		})
		.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
		// 古い順（日付、同じ日なら番号の小さい順）
		.sort((a, b) => (a.date === b.date ? a.part - b.part : a.date < b.date ? -1 : 1));

	const removed: string[] = [];
	let total = files.reduce((sum, entry) => sum + entry.size, 0);
	for (const entry of files) {
		if (keep.has(entry.file)) continue;
		if (entry.date < oldestKept || total > maxTotal) {
			unlinkSync(entry.file);
			removed.push(entry.name);
			total -= entry.size;
		}
	}
	return removed;
}

/** 1 行の JSON ログの分類を読む（壊れていればアプリケーションログとして扱う） */
function categoryOf(line: string): string | undefined {
	try {
		return (JSON.parse(line) as { category?: unknown }).category as string | undefined;
	} catch {
		return undefined;
	}
}

/**
 * Pino の出力先。分類ごとにファイルへ振り分け、必要なら標準出力にも書く。
 * 片付けは起動時・ファイルの切り替え時・1 時間ごとに行う
 */
export function createLogDestination(options: {
	directories: LogDirectories;
	/** 保存期間（日）。null の間（設定を読む前）は片付けない。既定より短い・長い設定のログを誤って消さないため */
	retentionDays: number | null;
	maxFileBytes?: number;
	maxTotalBytes?: number;
	/** 標準出力にも書く（開発時） */
	echo?: NodeJS.WritableStream;
	now?: () => Date;
	cleanupIntervalMs?: number;
}) {
	const now = options.now ?? (() => new Date());
	let retentionDays = options.retentionDays;
	const writers: { directory: string; writer: FileWriter }[] = [];
	const cleanup = () => {
		if (retentionDays === null) return;
		for (const { directory, writer } of writers) {
			try {
				cleanupLogs({
					directory,
					retentionDays,
					maxTotalBytes: options.maxTotalBytes,
					keep: [writer.currentFile()],
					now: now(),
				});
			} catch {
				// 片付けに失敗してもログの書き込みは続ける
			}
		}
	};
	const make = (directory: string, prefix: 'app' | 'recording') => {
		const writer = createRotatingFile({
			directory,
			prefix,
			maxFileBytes: options.maxFileBytes,
			now,
			onRotate: cleanup,
		});
		writers.push({ directory, writer });
		return writer;
	};
	const application = make(options.directories.application, 'app');
	const recordings = make(options.directories.recordings, 'recording');
	const timer = setInterval(cleanup, options.cleanupIntervalMs ?? 60 * 60 * 1_000);
	timer.unref?.();
	cleanup();

	return {
		write(line: string) {
			try {
				(categoryOf(line) === 'recording' ? recordings : application).write(line);
			} catch {
				// ディスクが一杯などで書けなくても、ログを呼んだ処理（録画など）を止めない
			}
			options.echo?.write(line);
		},
		/** 設定（log_retention）を読んだ後に保存期間を変える */
		setRetentionDays(days: number) {
			retentionDays = days;
			cleanup();
		},
		close() {
			clearInterval(timer);
			application.close();
			recordings.close();
		},
		cleanup,
	};
}

import { describe, expect, it } from 'vitest';
import { toProgressMessage } from './progress-message';

describe('toProgressMessage', () => {
	it.each([
		'[download]  12.3% of ~  1.20GiB at    3.00MiB/s ETA 00:10 (frag 5/100)',
		'[download] 100% of   10.00MiB in 00:00:03 at 3.00MiB/s',
		'[download] 1024 bytes',
		'[download] ~   1.20GiB at 3.00MiB/s (frag 12/?)',
	])('進捗行は通す: %s', (line) => {
		expect(toProgressMessage(line)).toBe(line.trim());
	});

	it.each([
		'[download] Destination: /Users/someone/Movies/YouTubeLiveRecorder/temporary/x/attempt-1/abc.mp4',
		'[Merger] Merging formats into "/Users/someone/Movies/abc.mp4"',
		'[youtube] Extracting URL: https://www.youtube.com/watch?v=dQw4w9WgXcQ',
		'[download] Resuming download at byte 1024',
		'[download] /tmp/abc.mp4 has already been downloaded',
		'[download] 10% of C:\\Users\\a\\b.mp4',
		'[download] 10% https://example.com/x',
		'[info] Downloading 1 format(s): 137+140',
		'',
	])('進捗以外の行やパスを含む行は通さない: %s', (line) => {
		expect(toProgressMessage(line)).toBeNull();
	});

	it('構造化した進捗行は、数値だけから文を組み立てる', () => {
		const line =
			'[progress] {"status":"downloading","downloaded_bytes":2048,"total_bytes":4096,"speed":null,"filename":"/Users/someone/Movies/a.mp4"}';
		const message = toProgressMessage(line);
		expect(message).toBe('50.0%（2.00 KiB / 4.00 KiB）');
		expect(message).not.toContain('/Users');
	});

	it('構造化した行が壊れていれば通さない', () => {
		expect(toProgressMessage('[progress] {"downloaded_bytes":')).toBeNull();
	});

	it('長い行は切り詰める', () => {
		const line = `[download] 1% ${'x'.repeat(500)}`;
		expect(toProgressMessage(line)?.length).toBe(200);
	});
});

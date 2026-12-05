import { Writable } from 'node:stream';

/** テスト用：ログ出力を 1 行ずつ JSON として集める */
export function createMemoryStream(): { stream: Writable; lines: () => Record<string, unknown>[] } {
	const chunks: string[] = [];
	const stream = new Writable({
		write(chunk, _encoding, callback) {
			chunks.push(chunk.toString());
			callback();
		},
	});
	return {
		stream,
		lines: () =>
			chunks
				.join('')
				.split('\n')
				.filter((line) => line !== '')
				.map((line) => JSON.parse(line) as Record<string, unknown>),
	};
}

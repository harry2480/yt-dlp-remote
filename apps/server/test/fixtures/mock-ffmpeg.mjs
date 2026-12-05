#!/usr/bin/env node
// 模擬 FFmpeg（要件定義 §24.5）。入力ファイルをつなげて出力ファイルに書く（実際の結合はしない）。
//   -n があり出力先が既にあれば失敗する
//   MOCK_FFMPEG_FAIL=1 … 出力を途中まで書いて終了コード 1 で終わる
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const output = args.at(-1);
const inputs = args.flatMap((arg, index) => (args[index - 1] === '-i' ? [arg] : []));
if (args.includes('-n') && existsSync(output)) {
	process.stderr.write('mock-ffmpeg: File already exists\n');
	process.exit(1);
}
writeFileSync(output, '');
if (process.env.MOCK_FFMPEG_FAIL === '1') {
	appendFileSync(output, Buffer.alloc(16));
	process.stderr.write('mock-ffmpeg: Conversion failed\n');
	process.exit(1);
}
for (const input of inputs) appendFileSync(output, readFileSync(input));

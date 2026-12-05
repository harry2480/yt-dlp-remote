#!/usr/bin/env node
// 模擬 FFprobe（要件定義 §24.5）。ファイル名から映像・音声の有無を決めて、ffprobe と同じ形の JSON を出す。
//   <名前>.fNNN.m4a … 音声のみ（aac）、<名前>.fNNN.mp4・.webm … 映像のみ（h264・vp9）、それ以外 … 映像と音声
//   MOCK_FFPROBE_FAIL=1 … 読み取れないファイルとして終了コード 1 で終わる
import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
const file = args[args.indexOf('-i') + 1];
if (process.env.MOCK_FFPROBE_FAIL === '1' || !file || !existsSync(file)) {
	process.stderr.write('mock-ffprobe: Invalid data found when processing input\n');
	process.exit(1);
}
const streams = [];
if (/\.f\d+\.m4a$/.test(file)) {
	streams.push({ codec_type: 'audio', codec_name: 'aac' });
} else if (/\.f\d+\.webm$/.test(file)) {
	streams.push({ codec_type: 'video', codec_name: 'vp9' });
} else if (/\.f\d+\.mp4$/.test(file)) {
	streams.push({ codec_type: 'video', codec_name: 'h264' });
} else {
	streams.push(
		{ codec_type: 'video', codec_name: 'h264' },
		{ codec_type: 'audio', codec_name: 'aac' },
	);
}
process.stdout.write(
	JSON.stringify({
		streams,
		format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '12.400000' },
	}),
);

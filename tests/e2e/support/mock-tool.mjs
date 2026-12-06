// E2E で使う模擬の yt-dlp・FFmpeg・FFprobe（要件定義 §24.5）。実際の YouTube へはアクセスしない。
// 結合テストの模擬（apps/server/test/fixtures/）をそのまま使い、次の 2 点だけを足す。
//   - 依存ツールの確認（yt-dlp --version、ffmpeg -version）に版を答える
//   - 録画の動作を動画 ID の先頭 1 文字で切り替える。サーバーは子プロセスへ環境変数を引き継がない
//     （§15）ため、MOCK_YTDLP_SCENARIO をここで決める
//       L … long（止められるまで録画を続ける）
//       W … delayed-start（配信開始を 20 秒待ってから、止められるまで録画を続ける）
//       それ以外 … normal（すぐに録画を終えて正常終了する）
//
// 起動: node mock-tool.mjs <yt-dlp | ffmpeg | ffprobe> [ツールへの引数...]
// （start-server.mjs が作るラッパーから呼ばれる）

const FIXTURES = new URL('../../../apps/server/test/fixtures/', import.meta.url);

const [tool, ...args] = process.argv.slice(2);
// 読み込む模擬が process.argv.slice(2) をツールへの引数として読めるよう、ツール名を取り除く
process.argv.splice(2, 1);

/** 動画 ID の先頭 1 文字で決める、模擬録画エンジンの動作 */
function selectScenario(url) {
	let videoId = '';
	try {
		videoId = new URL(url).searchParams.get('v') ?? '';
	} catch {
		// 動画の URL でなければ既定の動作にする（模擬側で引数の誤りとして扱われる）
	}
	switch (videoId[0]) {
		case 'L':
			return { MOCK_YTDLP_SCENARIO: 'long' };
		case 'W':
			return {
				MOCK_YTDLP_SCENARIO: 'delayed-start',
				MOCK_YTDLP_DELAY_MS: '20000',
				MOCK_YTDLP_DURATION_MS: String(60 * 60_000),
			};
		default:
			return { MOCK_YTDLP_SCENARIO: 'normal' };
	}
}

switch (tool) {
	case 'yt-dlp':
		if (args.includes('--version')) {
			process.stdout.write('2026.01.01\n');
			process.exit(0);
		}
		Object.assign(process.env, selectScenario(args.at(-1)));
		await import(new URL('mock-ytdlp.mjs', FIXTURES).href);
		break;
	case 'ffmpeg':
	case 'ffprobe':
		if (args.includes('-version')) {
			process.stdout.write(`${tool} version 7.1-e2e-mock Copyright (c) 2000-2024\n`);
			process.exit(0);
		}
		await import(new URL(`mock-${tool}.mjs`, FIXTURES).href);
		break;
	default:
		process.stderr.write(`mock-tool: 未知のツール ${tool}\n`);
		process.exit(2);
}

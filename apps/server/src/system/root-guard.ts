/**
 * root 権限での起動の拒否（要件定義 §15.9）。
 * root で動くと、信頼できないメディアを扱う yt-dlp・FFmpeg・FFprobe も root で動き、
 * DB・ログ・録画ファイルが root の所有になって一般ユーザーで戻したときに書けなくなる。
 * サーバー本体と各 CLI の入口で、ほかの処理（ファイルの作成を含む）より先に確かめる
 */

type ProcessIds = { uid: number; euid: number };

export const ROOT_REFUSED_MESSAGE =
	'root 権限では実行できません。yt-dlp・FFmpeg も root で動き、データやログが root の所有になるためです。ログインしている一般ユーザーで実行してください（sudo を付けない）';

/** 実ユーザー・実効ユーザーのどちらかが root（0）か */
export function isRoot(ids: ProcessIds): boolean {
	return ids.uid === 0 || ids.euid === 0;
}

function currentIds(): ProcessIds {
	// POSIX 以外では取れない。root ではないとみなす
	return { uid: process.getuid?.() ?? -1, euid: process.geteuid?.() ?? -1 };
}

/** root なら理由を標準エラー出力に書いて、終了コード 1 で終わる */
export function exitIfRoot(ids: ProcessIds = currentIds()): void {
	if (!isRoot(ids)) return;
	process.stderr.write(`${ROOT_REFUSED_MESSAGE}\n`);
	process.exit(1);
}

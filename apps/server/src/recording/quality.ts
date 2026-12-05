import type { RecordingQuality } from '@app/shared';

/**
 * 録画品質を yt-dlp の format 指定へ変換する（要件定義 FR-006）。
 * 指定画質が無い場合も、その画質以下で最適な形式を選ぶ。
 */
export function toYtDlpFormat(quality: RecordingQuality): string {
	switch (quality) {
		case 'best':
			return 'bv*+ba/b';
		case 'audio_only':
			// 再エンコードせずに m4a を保証するため、m4a の音声が無い場合は代替せず失敗させる（§7.7）
			return 'ba[ext=m4a]';
		case '2160p':
		case '1440p':
		case '1080p':
		case '720p':
		case '480p': {
			const height = Number.parseInt(quality, 10);
			return `bv*[height<=${height}]+ba/b[height<=${height}]`;
		}
		default: {
			// DB や API から想定外の値が来た場合に、undefined を引数へ混ぜない
			const unexpected: never = quality;
			throw new Error(`未対応の録画品質です: ${String(unexpected)}`);
		}
	}
}

export function isAudioOnly(quality: RecordingQuality): boolean {
	return quality === 'audio_only';
}

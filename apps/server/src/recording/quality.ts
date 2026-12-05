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
			return 'ba[ext=m4a]/ba';
		case '2160p':
		case '1440p':
		case '1080p':
		case '720p':
		case '480p': {
			const height = Number.parseInt(quality, 10);
			return `bv*[height<=${height}]+ba/b[height<=${height}]`;
		}
	}
}

export function isAudioOnly(quality: RecordingQuality): boolean {
	return quality === 'audio_only';
}

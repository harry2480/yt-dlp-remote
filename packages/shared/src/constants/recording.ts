/** 録画品質の設定値（要件定義 FR-006） */
export const RECORDING_QUALITIES = [
	'best',
	'2160p',
	'1440p',
	'1080p',
	'720p',
	'480p',
	'audio_only',
] as const;

export type RecordingQuality = (typeof RECORDING_QUALITIES)[number];

/** 録画品質の既定値（FR-006：1080p以下） */
export const DEFAULT_RECORDING_QUALITY: RecordingQuality = '1080p';

/**
 * 結合後のコンテナ形式の判定（要件定義 §7.7）。
 * 映像・音声のコーデックがどちらも MP4 に格納できる場合だけ MP4、それ以外と判定できない場合は MKV、
 * 映像が無く音声が MP4 系（AAC など）に格納できる場合は m4a とする。再エンコードはしない。
 *
 * コーデック名は FFprobe の codec_name（h264、hevc、av1、aac など）で判定する。
 */

/** MP4 に格納でき、iPhone の Safari でも再生できる映像コーデック */
const MP4_VIDEO_CODECS = new Set(['h264', 'hevc', 'av1']);
/** MP4 / m4a に格納できる音声コーデック */
const MP4_AUDIO_CODECS = new Set(['aac', 'mp3', 'alac', 'ac3', 'eac3']);

export type Container = 'mp4' | 'mkv' | 'm4a';

export function chooseContainer(codecs: {
	videoCodec: string | null;
	audioCodec: string | null;
}): Container {
	const video = codecs.videoCodec?.toLowerCase() ?? null;
	const audio = codecs.audioCodec?.toLowerCase() ?? null;
	if (video === null) {
		return audio !== null && MP4_AUDIO_CODECS.has(audio) ? 'm4a' : 'mkv';
	}
	const audioFits = audio === null || MP4_AUDIO_CODECS.has(audio);
	return MP4_VIDEO_CODECS.has(video) && audioFits ? 'mp4' : 'mkv';
}

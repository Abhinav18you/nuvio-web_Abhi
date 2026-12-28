export type CompanionOs = "macos" | "linux" | "windows";

export interface HealthResponse {
	ok: true;
	os: CompanionOs;
	ffmpeg: boolean;
	ffprobe: boolean;
	activeJobs: number;
	version: string;
}

export interface AudioTrackInfo {
	/** 0-based index among audio tracks (`-map 0:a:<index>`). */
	index: number;
	/** FFmpeg global stream index. */
	streamIndex: number;
	language: string;
	title: string;
	codec: string;
	channels: number;
	channelLayout: string;
	default: boolean;
	original: boolean;
	/** True when stereo/mono AAC/MP3/Opus playable without audio transcode. */
	browserSafe: boolean;
}

export interface SubtitleTrackInfo {
	/** 0-based index among subtitle tracks (`-map 0:s:<index>`). */
	index: number;
	/** FFmpeg global stream index. */
	streamIndex: number;
	language: string;
	title: string;
	codec: string;
	default: boolean;
	/** True for text-based codecs extractable cleanly to WebVTT. */
	textBased: boolean;
}

export interface ProbeResponse {
	ok: true;
	videoCodec: string | null;
	videoWidth: number | null;
	videoHeight: number | null;
	duration: number | null;
	formatName: string | null;
	audioTracks: AudioTrackInfo[];
	subtitleTracks: SubtitleTrackInfo[];
}

export interface CompanionErrorResponse {
	ok: false;
	error: string;
}

export interface RemuxRequestOptions {
	/** Probed audio renditions to package alongside one shared video. */
	audioTracks?: AudioTrackInfo[];
	url: string;
	headers?: Record<string, string>;
	audioIndex: number;
	start: number;
	videoCodec: string | null;
	audioCodec: string | null;
	audioChannels: number | null;
	allowHevcCopy: boolean;
	forceVideoTranscode?: boolean;
	videoEncoder?: "videotoolbox" | "libx264";
	os: CompanionOs;
}

export type CompanionMode = "browser" | "companion";
export type CompanionOs = "macos" | "linux" | "windows";
export type CompanionStatus = "idle" | "checking" | "online" | "offline";

export interface CompanionConfig {
	mode: CompanionMode;
	url: string;
	token: string;
}

export interface CompanionHealth {
	ok: true;
	os: CompanionOs;
	ffmpeg: boolean;
	ffprobe: boolean;
	activeJobs: number;
	version: string;
}

export interface CompanionAudioTrack {
	index: number;
	streamIndex: number;
	language: string;
	title: string;
	codec: string;
	channels: number;
	channelLayout: string;
	default: boolean;
	original: boolean;
	browserSafe: boolean;
}

export interface CompanionSubtitleTrack {
	index: number;
	streamIndex: number;
	language: string;
	title: string;
	codec: string;
	default: boolean;
	textBased: boolean;
}

export interface CompanionProbe {
	ok: true;
	videoCodec: string | null;
	videoWidth: number | null;
	videoHeight: number | null;
	duration: number | null;
	formatName: string | null;
	audioTracks: CompanionAudioTrack[];
	subtitleTracks: CompanionSubtitleTrack[];
}

export type HealthCheckResult =
	| { ok: true; health: CompanionHealth; latencyMs: number }
	| { ok: false; error: string; latencyMs: number };

export type ShutdownResult =
	| { ok: true; killedJobs: number }
	| { ok: false; error: string };

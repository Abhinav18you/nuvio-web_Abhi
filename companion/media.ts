import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import process from "node:process";
import type { ProcessRegistry } from "./process-registry.ts";
import { formatFfmpegHeaders } from "./security.ts";
import type {
	AudioTrackInfo,
	CompanionOs,
	ProbeResponse,
	RemuxRequestOptions,
	SubtitleTrackInfo,
} from "./types.ts";

const BROWSER_SAFE_VIDEO_CODECS = new Set(["h264"]);
const BROWSER_SAFE_AUDIO_CODECS = new Set(["aac", "mp3", "opus"]);
const TEXT_SUBTITLE_CODECS = new Set([
	"subrip",
	"srt",
	"ass",
	"ssa",
	"webvtt",
	"mov_text",
	"text",
]);

const PROBE_TIMEOUT_MS = 8000;
const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
const PROBE_CACHE_MAX = 64;

export function detectOs(platform: string = process.platform): CompanionOs {
	if (platform === "darwin") {
		return "macos";
	}
	if (platform === "win32") {
		return "windows";
	}
	return "linux";
}

/** Resolves a binary path, checking common Homebrew locations on macOS. */
export function resolveBinary(name: "ffmpeg" | "ffprobe"): string {
	if (process.platform === "darwin") {
		for (const candidate of [
			`/opt/homebrew/bin/${name}`,
			`/usr/local/bin/${name}`,
		]) {
			if (existsSync(candidate)) {
				return candidate;
			}
		}
	}
	return name;
}

export function checkBinary(name: "ffmpeg" | "ffprobe"): boolean {
	const bin = resolveBinary(name);
	const result = spawnSync(bin, ["-version"], {
		stdio: "ignore",
		windowsHide: true,
		timeout: 5000,
	});
	return result.status === 0;
}

interface FfprobeStream {
	index?: number;
	codec_type?: string;
	codec_name?: string;
	width?: number;
	height?: number;
	channels?: number;
	channel_layout?: string;
	disposition?: { default?: number; original?: number };
	tags?: Record<string, string>;
}

interface FfprobeOutput {
	streams?: FfprobeStream[];
	format?: { duration?: string; format_name?: string };
}

function readTag(
	tags: Record<string, string> | undefined,
	keys: string[],
): string {
	if (!tags) {
		return "";
	}
	for (const key of keys) {
		const hit = tags[key] ?? tags[key.toUpperCase()] ?? tags[key.toLowerCase()];
		if (hit?.trim()) {
			return hit.trim();
		}
	}
	return "";
}

/** Converts raw `ffprobe` JSON output into the companion's normalized probe shape. */
export function parseProbeOutput(raw: FfprobeOutput): ProbeResponse {
	const streams = raw.streams ?? [];
	const video = streams.find((stream) => stream.codec_type === "video");
	const audioTracks: AudioTrackInfo[] = [];
	const subtitleTracks: SubtitleTrackInfo[] = [];

	let audioIndex = 0;
	let subtitleIndex = 0;
	for (const stream of streams) {
		const codec = (stream.codec_name ?? "").toLowerCase();
		if (stream.codec_type === "audio") {
			const channels = stream.channels ?? 0;
			audioTracks.push({
				index: audioIndex,
				streamIndex: stream.index ?? audioIndex,
				language: readTag(stream.tags, ["language"]),
				title: readTag(stream.tags, ["title", "handler_name"]),
				codec,
				channels,
				channelLayout: stream.channel_layout ?? "",
				default: stream.disposition?.default === 1,
				original: stream.disposition?.original === 1,
				browserSafe:
					BROWSER_SAFE_AUDIO_CODECS.has(codec) &&
					(channels === 0 || channels <= 2),
			});
			audioIndex += 1;
		} else if (stream.codec_type === "subtitle") {
			subtitleTracks.push({
				index: subtitleIndex,
				streamIndex: stream.index ?? subtitleIndex,
				language: readTag(stream.tags, ["language"]),
				title: readTag(stream.tags, ["title", "handler_name"]),
				codec,
				default: stream.disposition?.default === 1,
				textBased: TEXT_SUBTITLE_CODECS.has(codec),
			});
			subtitleIndex += 1;
		}
	}

	return probeMetadata(raw, video, audioTracks, subtitleTracks);
}

interface CacheEntry {
	at: number;
	value: ProbeResponse;
}

export class ProbeCache {
	readonly pending = new Map<string, Promise<ProbeResponse>>();
	readonly #entries = new Map<string, CacheEntry>();

	static keyFor(url: string, headers: Record<string, string>): string {
		const sorted = Object.entries(headers).sort(([a], [b]) =>
			a.localeCompare(b),
		);
		return JSON.stringify([url, sorted]);
	}

	get(url: string, headers: Record<string, string>): ProbeResponse | null {
		const key = ProbeCache.keyFor(url, headers);
		const hit = this.#entries.get(key);
		if (!hit) {
			return null;
		}
		if (Date.now() - hit.at > PROBE_CACHE_TTL_MS) {
			this.#entries.delete(key);
			return null;
		}
		return hit.value;
	}

	set(
		url: string,
		headers: Record<string, string>,
		value: ProbeResponse,
	): void {
		if (this.#entries.size >= PROBE_CACHE_MAX) {
			const oldest = this.#entries.keys().next().value;
			if (oldest !== undefined) {
				this.#entries.delete(oldest);
			}
		}
		this.#entries.set(ProbeCache.keyFor(url, headers), {
			at: Date.now(),
			value,
		});
	}
}

function inputHeaders(url: string, headers: Record<string, string>) {
	if (!/^https?:\/\//i.test(url)) {
		return [];
	}
	const { "user-agent": agent = "Mozilla/5.0 Nuvio/1.2", ...extra } = headers;
	const formatted = formatFfmpegHeaders(extra);
	return ["-user_agent", agent, ...(formatted ? ["-headers", formatted] : [])];
}

export function runProbe(
	url: string,
	headers: Record<string, string>,
	{
		registry,
		cache,
		deep = false,
	}: { registry: ProcessRegistry; cache: ProbeCache; deep?: boolean },
): Promise<ProbeResponse> {
	const timeout = deep ? 22_000 : PROBE_TIMEOUT_MS;
	const cached = cache.get(url, headers);
	if (cached && !deep) {
		return Promise.resolve(cached);
	}
	const key = ProbeCache.keyFor(url, headers);
	const pending = cache.pending.get(key);
	if (pending !== undefined) {
		return pending;
	}
	const args: string[] = ["-v", "error", "-print_format", "json"];
	args.push(
		...inputHeaders(url, headers),
		"-rw_timeout",
		deep ? "15000000" : "6000000",
		"-analyzeduration",
		deep ? "8M" : "2M",
		"-probesize",
		deep ? "15M" : "3M",
		"-show_format",
		"-show_streams",
		url,
	);
	const task = new Promise<ProbeResponse>((resolve, reject) => {
		const proc = spawn(resolveBinary("ffprobe"), args, {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const jobId = registry.register("ffprobe", proc, {
			maxRuntimeMs: timeout + 5000,
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			registry.kill(jobId);
		}, timeout);

		proc.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		proc.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		proc.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		proc.once("close", (code) => {
			clearTimeout(timer);
			if (timedOut) {
				reject(new Error("Upstream probe timed out"));
				return;
			}
			if (code !== 0) {
				const detail = Buffer.concat(stderr).toString("utf8").trim();
				reject(new Error(detail || `ffprobe exited with ${code}`));
				return;
			}
			try {
				const parsed = parseProbeOutput(
					JSON.parse(Buffer.concat(stdout).toString("utf8")) as FfprobeOutput,
				);
				cache.set(url, headers, parsed);
				resolve(parsed);
			} catch (error) {
				reject(error);
			}
		});
	});
	cache.pending.set(key, task);
	return task.finally(() => cache.pending.delete(key));
}

function shouldCopyVideo(options: RemuxRequestOptions): boolean {
	if (options.forceVideoTranscode) {
		return false;
	}
	if (!options.videoCodec) {
		return false;
	}
	const codec = options.videoCodec.toLowerCase();
	if (BROWSER_SAFE_VIDEO_CODECS.has(codec)) {
		return true;
	}
	return codec === "hevc" && options.allowHevcCopy;
}

function shouldCopyAudio(options: RemuxRequestOptions): boolean {
	if (!options.audioCodec) {
		return false;
	}
	const codec = options.audioCodec.toLowerCase();
	const channels = options.audioChannels ?? 0;
	return codec === "aac" && channels > 0 && channels <= 2;
}

// Cap transcoded H.264 width at 1920px with even dimensions and 8-bit yuv420p:
// prevents Apple VideoToolbox -12902 (kVTParameterErr) on 4K/10-bit/odd inputs
// and keeps mobile CPU/bandwidth fast.
const SAFE_VIDEO_FILTER =
	"scale='trunc(min(1920,iw)/2)*2':-2:flags=fast_bilinear,format=yuv420p";

function appendTranscodeVideoArgs(
	args: string[],
	options: RemuxRequestOptions,
	mode: "remux" | "hls",
): "videotoolbox" | "libx264" {
	const useVideoToolbox = options.videoEncoder
		? options.videoEncoder === "videotoolbox"
		: options.os === "macos";
	const gop = mode === "hls" ? "48" : "60";

	args.push("-vf", SAFE_VIDEO_FILTER);
	if (useVideoToolbox) {
		args.push(
			"-c:v",
			"h264_videotoolbox",
			"-realtime",
			"true",
			"-b:v",
			"5500k",
			"-allow_sw",
			"1",
			"-profile:v",
			"high",
			"-pix_fmt",
			"yuv420p",
			"-g",
			gop,
		);
	} else {
		args.push(
			"-c:v",
			"libx264",
			"-preset",
			"ultrafast",
			"-tune",
			"zerolatency",
			"-crf",
			"23",
			"-profile:v",
			"high",
			"-pix_fmt",
			"yuv420p",
			"-g",
			gop,
		);
	}
	if (mode === "hls") {
		args.push(
			"-keyint_min",
			"48",
			"-sc_threshold",
			"0",
			"-force_key_frames",
			"expr:gte(t,n_forced*2)",
		);
	}
	return useVideoToolbox ? "videotoolbox" : "libx264";
}

/** Pure FFmpeg CLI argument builder for browser-safe fMP4 remuxing. */
export function buildRemuxArgs(options: RemuxRequestOptions): {
	args: string[];
	videoMode: "copy" | "transcode";
	videoEncoder: "videotoolbox" | "libx264" | null;
	audioMode: "copy" | "transcode";
} {
	const args: string[] = ["-hide_banner", "-loglevel", "error"];
	const formattedHeaders = formatFfmpegHeaders(options.headers ?? {});
	if (formattedHeaders) {
		args.push("-headers", formattedHeaders);
	}
	if (/^https?:\/\//i.test(options.url)) {
		args.push(
			"-reconnect",
			"1",
			"-reconnect_streamed",
			"1",
			"-reconnect_delay_max",
			"5",
		);
	}
	const start =
		Number.isFinite(options.start) && options.start > 0 ? options.start : 0;
	if (start > 0) {
		args.push("-ss", start.toFixed(3));
	}
	args.push(
		"-i",
		options.url,
		"-map",
		"0:v:0?",
		"-map",
		`0:a:${Math.max(0, Math.floor(options.audioIndex))}?`,
	);

	const copyVideo = shouldCopyVideo(options);
	let videoEncoder: "videotoolbox" | "libx264" | null = null;
	if (copyVideo) {
		args.push("-c:v", "copy");
		if (options.videoCodec?.toLowerCase() === "hevc") {
			args.push("-tag:v", "hvc1");
		}
	} else {
		videoEncoder = appendTranscodeVideoArgs(args, options, "remux");
	}

	const copyAudio = shouldCopyAudio(options);
	if (copyAudio) {
		args.push("-c:a", "copy");
	} else {
		args.push("-c:a", "aac", "-ac", "2", "-b:a", "192k", "-ar", "48000");
	}

	args.push(
		"-sn",
		"-dn",
		"-avoid_negative_ts",
		"make_zero",
		"-f",
		"mp4",
		"-movflags",
		"frag_keyframe+empty_moov+default_base_moof",
		"pipe:1",
	);

	return {
		args,
		videoMode: copyVideo ? "copy" : "transcode",
		videoEncoder,
		audioMode: copyAudio ? "copy" : "transcode",
	};
}

/**
 * Pure FFmpeg CLI argument builder for MPEG-TS or fMP4 HLS playback across
 * Safari (Mac & iPadOS), Brave, Helium, Chrome, and Android.
 */
export function buildHlsArgs(
	options: RemuxRequestOptions,
	outputDir: string,
): {
	args: string[];
	videoMode: "copy" | "transcode";
	videoEncoder: "videotoolbox" | "libx264" | null;
	audioMode: "copy" | "transcode";
} {
	const { args, copyVideo, fmp4 } = hlsInput(options);
	const { tracks, multi } = mapInputs(args, options);
	if (fmp4) {
		args.push(
			"-tag:v",
			"hvc1",
			"-hls_segment_type",
			"fmp4",
			"-hls_fmp4_init_filename",
			multi ? "init_%v.mp4" : "init.mp4",
		);
	}
	const extension = fmp4 ? "m4s" : "ts";
	let videoEncoder: "videotoolbox" | "libx264" | null = null;
	if (copyVideo) {
		args.push("-c:v", "copy");
	} else {
		videoEncoder = appendTranscodeVideoArgs(args, options, "hls");
	}

	// At a non-keyframe seek, copying AAC while encoding video leaves audio
	// preroll before the first picture. Trim both streams with accurate seek.
	const copyAudio =
		!multi && (copyVideo || !options.start) && shouldCopyAudio(options);
	if (copyAudio) {
		args.push("-c:a", "copy");
	} else {
		args.push("-c:a", "aac", "-ac", "2", "-b:a", "192k", "-ar", "48000");
	}

	if (multi) {
		args.push(
			"-var_stream_map",
			["v:0", ...tracks.map((_, index) => `a:${index}`)].join(" "),
		);
	}
	args.push(
		"-sn",
		"-dn",
		"-f",
		"hls",
		"-hls_flags",
		"independent_segments+temp_file",
		"-hls_init_time",
		"1",
		"-hls_time",
		"2",
		"-hls_list_size",
		"0",
		"-hls_playlist_type",
		"event",
		"-hls_segment_filename",
		multi
			? `${outputDir}/seg_%v_%05d.${extension}`
			: `${outputDir}/seg_%05d.${extension}`,
		multi ? `${outputDir}/track_%v.m3u8` : `${outputDir}/index.m3u8`,
	);

	return {
		args,
		videoMode: copyVideo ? "copy" : "transcode",
		videoEncoder,
		audioMode: copyAudio ? "copy" : "transcode",
	};
}

export function buildSubtitleArgs(
	url: string,
	headers: Record<string, string>,
	subtitleIndex: number,
): string[] {
	const args: string[] = ["-hide_banner", "-loglevel", "error"];
	const formattedHeaders = formatFfmpegHeaders(headers);
	if (formattedHeaders) {
		args.push("-headers", formattedHeaders);
	}
	args.push(
		"-i",
		url,
		"-map",
		`0:s:${Math.max(0, Math.floor(subtitleIndex))}`,
		"-f",
		"webvtt",
		"pipe:1",
	);
	return args;
}

function hlsInput(options: RemuxRequestOptions) {
	const args: string[] = ["-hide_banner", "-loglevel", "error"];
	args.push(
		"-progress",
		"pipe:1",
		"-stats_period",
		"0.25",
		"-fflags",
		"+genpts+discardcorrupt",
		"-analyzeduration",
		"3M",
		"-probesize",
		"5M",
		...inputHeaders(options.url, options.headers ?? {}),
	);
	if (/^https?:\/\//i.test(options.url)) {
		args.push(
			"-rw_timeout",
			"15000000",
			"-reconnect",
			"1",
			"-reconnect_streamed",
			"1",
			"-reconnect_on_network_error",
			"1",
			"-reconnect_delay_max",
			"3",
			"-multiple_requests",
			"1",
		);
	}
	const copyVideo = shouldCopyVideo(options);
	const fmp4 = copyVideo && options.videoCodec?.toLowerCase() === "hevc";
	if (
		!copyVideo &&
		(options.videoEncoder
			? options.videoEncoder === "videotoolbox"
			: options.os === "macos") &&
		["hevc", "h264"].includes(options.videoCodec?.toLowerCase() ?? "")
	) {
		args.push("-hwaccel", "videotoolbox");
	}
	appendHlsSeek(args, options.start, copyVideo);
	return { args, copyVideo, fmp4 };
}

function probeMetadata(
	raw: FfprobeOutput,
	video: FfprobeStream | undefined,
	audioTracks: AudioTrackInfo[],
	subtitleTracks: SubtitleTrackInfo[],
): ProbeResponse {
	const parsedDuration = Number(raw.format?.duration);
	return {
		ok: true,
		videoCodec: video?.codec_name?.toLowerCase() ?? null,
		videoWidth: typeof video?.width === "number" ? video.width : null,
		videoHeight: typeof video?.height === "number" ? video.height : null,
		duration:
			Number.isFinite(parsedDuration) && parsedDuration > 0
				? parsedDuration
				: null,
		formatName: raw.format?.format_name ?? null,
		audioTracks,
		subtitleTracks,
	};
}

function mapInputs(args: string[], options: RemuxRequestOptions) {
	const tracks = options.audioTracks ?? [];
	const multi = tracks.length > 1;
	args.push("-i", options.url, "-map", "0:v:0");
	if (multi) {
		for (const track of tracks) {
			args.push("-map", `0:a:${track.index}`);
		}
	} else {
		const index = Math.max(0, Math.floor(options.audioIndex));
		args.push("-map", `0:a:${index}${index === 0 ? "?" : ""}`);
	}

	return { tracks, multi };
}

function appendHlsSeek(args: string[], start: number, copyVideo: boolean) {
	if (!Number.isFinite(start) || start <= 0) {
		return;
	}
	args.push("-ss", start.toFixed(3));
	// Keep matching audio preroll when video starts at the preceding keyframe.
	if (copyVideo) {
		args.push("-noaccurate_seek");
	}
}

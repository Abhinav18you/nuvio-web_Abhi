import {
	buildCompanionHlsUrl,
	buildCompanionProxyUrl,
} from "#lib/companion/client.js";
import type { CompanionConfig, CompanionProbe } from "#lib/companion/types.js";
import type { CodecVerdict } from "./codec-support.ts";

export interface RoutableStream {
	url: string | null;
	externalUrl: string | null;
	notWebReady: boolean;
	infoHash: string | null;
	requestHeaders?: Record<string, string>;
	videoCodec: string | null;
}

export interface PlaybackRouteInput {
	stream: RoutableStream | null;
	offlineSrc: string | null;
	preferExternal: boolean;
	codecVerdict: CodecVerdict;
	pageProtocol: string;
	companion: CompanionConfig;
	companionOnline: boolean;
	forceBrowserTry: boolean;
	forceProxy: boolean;
	remuxRequested: boolean;
	forceVideoTranscode?: boolean;
	singleAudio?: boolean;
	audioIndex: number;
	startAt: number;
	sessionId: string;
	probe: CompanionProbe | null;
	allowHevcInBrowser: boolean;
}

export type PlaybackBlockReason =
	| "none"
	| "p2p"
	| "external-preferred"
	| "codec"
	| "not-web-ready";

export type PlaybackRoute =
	| {
			mode: "direct";
			src: string;
			reason:
				| "offline"
				| "browser-direct"
				| "attempt-codec"
				| "attempt-not-web-ready";
			warning: string | null;
	  }
	| {
			mode: "companion-proxy";
			src: string;
			probeUrl: string;
			headers?: Record<string, string>;
			reason: "headers" | "http-mixed" | "not-web-ready" | "cors-fallback";
	  }
	| {
			mode: "companion-remux";
			src: string;
			probeUrl: string;
			headers?: Record<string, string>;
			audioIndex: number;
			startOffset: number;
			reason:
				| "audio-switch"
				| "audio-codec"
				| "video-codec"
				| "container"
				| "manual";
	  }
	| {
			mode: "blocked";
			reason: PlaybackBlockReason;
			canTryAnyway: boolean;
			companionHelps: boolean;
	  };

function isHttpUrl(url: string | null): url is string {
	return Boolean(url && /^https?:\/\//i.test(url));
}

function isPureP2p(stream: RoutableStream): boolean {
	if (stream.infoHash && !isHttpUrl(stream.url)) {
		return true;
	}
	if (stream.url?.startsWith("magnet:")) {
		return true;
	}
	return !stream.url;
}

function hasRequestHeaders(stream: RoutableStream): boolean {
	return Boolean(
		stream.requestHeaders && Object.keys(stream.requestHeaders).length > 0,
	);
}

const UNSUPPORTED_MOBILE_CONTAINER_FORMATS = [
	"matroska",
	"avi",
	"flv",
	"mpegts",
	"asf",
];

const UNSUPPORTED_CONTAINER_EXTENSIONS =
	/\.(mkv|avi|flv|ts|m2ts|wmv|mov)(\?|$|#)/i;

function isUnsupportedContainerUrl(url: string): boolean {
	return UNSUPPORTED_CONTAINER_EXTENSIONS.test(url);
}

function isUnsupportedContainerFormat(formatName: string | null): boolean {
	if (!formatName) {
		return false;
	}
	const lower = formatName.toLowerCase();
	return UNSUPPORTED_MOBILE_CONTAINER_FORMATS.some((token) =>
		lower.includes(token),
	);
}

function needsRemux(
	input: PlaybackRouteInput,
):
	| "audio-switch"
	| "audio-codec"
	| "video-codec"
	| "container"
	| "manual"
	| null {
	if (input.remuxRequested || input.forceVideoTranscode) {
		return "manual";
	}
	const probe = input.probe;
	if (!probe) {
		if (input.stream?.url && isUnsupportedContainerUrl(input.stream.url)) {
			return "container";
		}
		return null;
	}
	if (isUnsupportedContainerFormat(probe.formatName)) {
		return "container";
	}
	const targetAudio = probe.audioTracks.find(
		(track) => track.index === input.audioIndex,
	);
	if (targetAudio && !targetAudio.browserSafe) {
		return "audio-codec";
	}
	const videoCodec = probe.videoCodec?.toLowerCase() ?? "";
	if (
		videoCodec &&
		!["h264", "vp8", "vp9", "av1"].includes(videoCodec) &&
		!(videoCodec === "hevc" && input.allowHevcInBrowser)
	) {
		return "video-codec";
	}
	if (input.audioIndex > 0) {
		return "audio-switch";
	}
	return null;
}

function routeWithCompanion(
	input: PlaybackRouteInput,
	stream: RoutableStream,
	mediaUrl: string,
): PlaybackRoute | null {
	const remuxReason = needsRemux(input);
	if (remuxReason) {
		const src = buildCompanionHlsUrl(input.companion, {
			mediaUrl,
			headers: stream.requestHeaders,
			audioIndex: input.audioIndex,
			start: input.startAt,
			sessionId: input.sessionId,
			videoCodec: input.probe?.videoCodec ?? stream.videoCodec,
			allowHevcCopy: input.allowHevcInBrowser,
			forceVideoTranscode: input.forceVideoTranscode,
			multiAudio:
				!input.singleAudio && (input.probe?.audioTracks.length ?? 0) > 1,
		});
		if (src) {
			return {
				mode: "companion-remux",
				src,
				probeUrl: mediaUrl,
				headers: stream.requestHeaders,
				audioIndex: input.audioIndex,
				startOffset: Math.max(0, input.startAt),
				reason: remuxReason,
			};
		}
	}

	const proxyReason = proxyReasonFor(input, stream, mediaUrl);
	if (proxyReason) {
		const src = buildCompanionProxyUrl(
			input.companion,
			mediaUrl,
			stream.requestHeaders,
		);
		if (src) {
			return {
				mode: "companion-proxy",
				src,
				probeUrl: mediaUrl,
				headers: stream.requestHeaders,
				reason: proxyReason,
			};
		}
	}

	return null;
}

/**
 * Pure, centralized playback router deciding between direct browser playback,
 * companion `/proxy`, companion `/remux`, or an actionable blocked state.
 *
 * Browser-First rule: borderline codec labels and `notWebReady` HTTP streams
 * are NOT aggressively blocked upfront — they attempt direct playback (or can
 * be retried with "Try playing anyway") and escalate only on real failure.
 */
export function resolvePlaybackRoute(input: PlaybackRouteInput): PlaybackRoute {
	if (input.offlineSrc) {
		return {
			mode: "direct",
			src: input.offlineSrc,
			reason: "offline",
			warning: null,
		};
	}

	const stream = input.stream;
	if (!stream) {
		return {
			mode: "blocked",
			reason: "none",
			canTryAnyway: false,
			companionHelps: false,
		};
	}

	if (isPureP2p(stream)) {
		return {
			mode: "blocked",
			reason: "p2p",
			canTryAnyway: false,
			companionHelps: false,
		};
	}

	if (input.preferExternal && !input.forceBrowserTry) {
		return {
			mode: "blocked",
			reason: "external-preferred",
			canTryAnyway: true,
			companionHelps: false,
		};
	}

	const mediaUrl = stream.url as string;
	const companionActive =
		input.companion.mode === "companion" && input.companionOnline;

	if (companionActive) {
		const companionRoute = routeWithCompanion(input, stream, mediaUrl);
		if (companionRoute) {
			return companionRoute;
		}
	}

	// Definite browser-hostile codecs (e.g. Xvid) still allow an explicit override.
	if (
		input.codecVerdict === "unsupported" &&
		stream.videoCodec === "Xvid" &&
		!input.forceBrowserTry
	) {
		return {
			mode: "blocked",
			reason: "codec",
			canTryAnyway: true,
			companionHelps: true,
		};
	}

	if (stream.notWebReady && isHttpUrl(mediaUrl)) {
		return {
			mode: "direct",
			src: mediaUrl,
			reason: "attempt-not-web-ready",
			warning: "not-web-ready",
		};
	}

	if (input.codecVerdict === "unsupported") {
		return {
			mode: "direct",
			src: mediaUrl,
			reason: "attempt-codec",
			warning: stream.videoCodec,
		};
	}

	return {
		mode: "direct",
		src: mediaUrl,
		reason: "browser-direct",
		warning: null,
	};
}

/** Formats an actionable escalation hint when browser playback fails. */
export function diagnosePlaybackFailure(options: {
	hasRequestHeaders: boolean;
	audioRisky: boolean;
	notWebReady: boolean;
	isPlainHttp: boolean;
	pageProtocol: string;
	videoCodec: string | null;
}):
	| "headers"
	| "mixed-content"
	| "audio-codec"
	| "not-web-ready"
	| "video-codec"
	| "cors-or-stream" {
	if (options.hasRequestHeaders) {
		return "headers";
	}
	if (options.pageProtocol === "https:" && options.isPlainHttp) {
		return "mixed-content";
	}
	if (options.notWebReady) {
		return "not-web-ready";
	}
	if (options.audioRisky) {
		return "audio-codec";
	}
	if (options.videoCodec) {
		return "video-codec";
	}
	return "cors-or-stream";
}

function proxyReasonFor(
	input: PlaybackRouteInput,
	stream: RoutableStream,
	mediaUrl: string,
) {
	return hasRequestHeaders(stream)
		? "headers"
		: input.forceProxy
			? "cors-fallback"
			: stream.notWebReady
				? "not-web-ready"
				: input.pageProtocol === "https:" && mediaUrl.startsWith("http://")
					? "http-mixed"
					: null;
}

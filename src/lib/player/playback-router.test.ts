import { describe, expect, it } from "vitest";
import {
	diagnosePlaybackFailure,
	type PlaybackRouteInput,
	resolvePlaybackRoute,
} from "./playback-router.ts";

function baseInput(over: Partial<PlaybackRouteInput> = {}): PlaybackRouteInput {
	return {
		stream: {
			url: "https://cdn.test/movie.mp4",
			externalUrl: null,
			notWebReady: false,
			infoHash: null,
			videoCodec: null,
		},
		offlineSrc: null,
		preferExternal: false,
		codecVerdict: "supported",
		pageProtocol: "https:",
		companion: {
			mode: "browser",
			url: "http://127.0.0.1:11470",
			token: "tok",
		},
		companionOnline: false,
		forceBrowserTry: false,
		forceProxy: false,
		remuxRequested: false,
		audioIndex: 0,
		startAt: 0,
		sessionId: "s-1",
		probe: null,
		allowHevcInBrowser: true,
		...over,
	};
}

describe("resolvePlaybackRoute — Browser-First Mode", () => {
	it("plays offline downloads directly", () => {
		const route = resolvePlaybackRoute(
			baseInput({ offlineSrc: "blob:local-file" }),
		);
		expect(route).toEqual({
			mode: "direct",
			src: "blob:local-file",
			reason: "offline",
			warning: null,
		});
	});

	it("blocks pure P2P/magnet streams with no override", () => {
		const route = resolvePlaybackRoute(
			baseInput({
				stream: {
					url: "magnet:?xt=urn:btih:123",
					externalUrl: null,
					notWebReady: true,
					infoHash: "123",
					videoCodec: null,
				},
			}),
		);
		expect(route).toEqual({
			mode: "blocked",
			reason: "p2p",
			canTryAnyway: false,
			companionHelps: false,
		});
	});

	it("attempts notWebReady HTTP streams instead of dead-ending upfront", () => {
		const route = resolvePlaybackRoute(
			baseInput({
				stream: {
					url: "https://cdn.test/file.mkv",
					externalUrl: null,
					notWebReady: true,
					infoHash: null,
					videoCodec: null,
				},
			}),
		);
		expect(route).toMatchObject({
			mode: "direct",
			src: "https://cdn.test/file.mkv",
			reason: "attempt-not-web-ready",
		});
	});

	it("attempts borderline HEVC/AV1 streams instead of dead-ending", () => {
		const route = resolvePlaybackRoute(
			baseInput({
				codecVerdict: "unsupported",
				stream: {
					url: "https://cdn.test/hevc.mp4",
					externalUrl: null,
					notWebReady: false,
					infoHash: null,
					videoCodec: "HEVC",
				},
			}),
		);
		expect(route).toMatchObject({
			mode: "direct",
			reason: "attempt-codec",
			warning: "HEVC",
		});
	});

	it("blocks Xvid and external-preferred until Try anyway is clicked", () => {
		const xvid = resolvePlaybackRoute(
			baseInput({
				codecVerdict: "unsupported",
				stream: {
					url: "https://cdn.test/old.avi",
					externalUrl: null,
					notWebReady: false,
					infoHash: null,
					videoCodec: "Xvid",
				},
			}),
		);
		expect(xvid).toMatchObject({
			mode: "blocked",
			reason: "codec",
			canTryAnyway: true,
			companionHelps: true,
		});

		const forced = resolvePlaybackRoute(
			baseInput({
				codecVerdict: "unsupported",
				forceBrowserTry: true,
				stream: {
					url: "https://cdn.test/old.avi",
					externalUrl: null,
					notWebReady: false,
					infoHash: null,
					videoCodec: "Xvid",
				},
			}),
		);
		expect(forced.mode).toBe("direct");

		const ext = resolvePlaybackRoute(baseInput({ preferExternal: true }));
		expect(ext).toMatchObject({
			mode: "blocked",
			reason: "external-preferred",
			canTryAnyway: true,
		});
	});
});

describe("resolvePlaybackRoute — Companion Mode", () => {
	const companionCfg = {
		mode: "companion" as const,
		url: "http://192.168.1.20:11470",
		token: "pair-tok",
	};

	it("keeps browser-safe direct streams direct to save bandwidth", () => {
		const route = resolvePlaybackRoute(
			baseInput({ companion: companionCfg, companionOnline: true }),
		);
		expect(route.mode).toBe("direct");
	});

	it("proxies streams with proxyHeaders, notWebReady, or plain http on https", () => {
		const withHeaders = resolvePlaybackRoute(
			baseInput({
				companion: companionCfg,
				companionOnline: true,
				stream: {
					url: "https://cdn.test/a.m3u8",
					externalUrl: null,
					notWebReady: false,
					infoHash: null,
					requestHeaders: { referer: "https://origin.test" },
					videoCodec: null,
				},
			}),
		);
		expect(withHeaders.mode).toBe("companion-proxy");
		if (withHeaders.mode === "companion-proxy") {
			expect(withHeaders.reason).toBe("headers");
			expect(withHeaders.src).toContain("/proxy?");
		}

		const mixed = resolvePlaybackRoute(
			baseInput({
				companion: companionCfg,
				companionOnline: true,
				pageProtocol: "https:",
				stream: {
					url: "http://legacy.test/v.mp4",
					externalUrl: null,
					notWebReady: false,
					infoHash: null,
					videoCodec: null,
				},
			}),
		);
		expect(mixed).toMatchObject({
			mode: "companion-proxy",
			reason: "http-mixed",
		});
	});

	it("auto-remuxes MKV containers and supports forced H.264 video transcode", () => {
		const mkv = resolvePlaybackRoute(
			baseInput({
				companion: companionCfg,
				companionOnline: true,
				stream: {
					url: "https://cdn.test/release.1080p.mkv",
					externalUrl: null,
					notWebReady: false,
					infoHash: null,
					videoCodec: "HEVC",
				},
			}),
		);
		expect(mkv).toMatchObject({
			mode: "companion-remux",
			reason: "container",
		});

		const forcedTranscode = resolvePlaybackRoute(
			baseInput({
				companion: companionCfg,
				companionOnline: true,
				forceVideoTranscode: true,
				stream: {
					url: "https://cdn.test/movie.mp4",
					externalUrl: null,
					notWebReady: false,
					infoHash: null,
					videoCodec: "HEVC",
				},
			}),
		);
		expect(forcedTranscode.mode).toBe("companion-remux");
		if (forcedTranscode.mode === "companion-remux") {
			expect(forcedTranscode.src).toContain("vtranscode=1");
		}
	});

	it("remuxes when audio track is non-browser-safe or user switches track", () => {
		const input = baseInput({
			companion: companionCfg,
			companionOnline: true,
			audioIndex: 1,
			startAt: 315.5,
			probe: {
				ok: true,
				videoCodec: "h264",
				videoWidth: 1920,
				videoHeight: 1080,
				duration: 7200,
				formatName: "matroska",
				audioTracks: [
					{
						index: 0,
						streamIndex: 1,
						language: "eng",
						title: "English",
						codec: "aac",
						channels: 2,
						channelLayout: "stereo",
						default: true,
						original: true,
						browserSafe: true,
					},
					{
						index: 1,
						streamIndex: 2,
						language: "hin",
						title: "Hindi",
						codec: "ac3",
						channels: 6,
						channelLayout: "5.1",
						default: false,
						original: false,
						browserSafe: false,
					},
				],
				subtitleTracks: [],
			},
		});
		const route = resolvePlaybackRoute(input);
		const retry = resolvePlaybackRoute({
			...input,
			singleAudio: true,
			forceVideoTranscode: true,
		});
		expect(retry.mode).toBe("companion-remux");
		if (retry.mode === "companion-remux") {
			const query = new URL(retry.src).searchParams;
			expect(query.get("audio")).toBe("1");
			expect(query.get("start")).toBe("315.50");
			expect(query.has("multi")).toBe(false);
			expect(query.get("vtranscode")).toBe("1");
		}
		expect(route.mode).toBe("companion-remux");
		if (route.mode === "companion-remux") {
			expect(route.audioIndex).toBe(1);
			expect(route.startOffset).toBe(315.5);
			expect(route.src).toContain("/hls/");
			expect(route.src).toContain("/index.m3u8?");
			expect(route.src).toContain("audio=1");
			expect(route.src).toContain("start=315.50");
		}
	});
});

describe("diagnosePlaybackFailure", () => {
	it("prioritizes the most specific escalation reason", () => {
		expect(
			diagnosePlaybackFailure({
				hasRequestHeaders: true,
				audioRisky: true,
				notWebReady: true,
				isPlainHttp: true,
				pageProtocol: "https:",
				videoCodec: "HEVC",
			}),
		).toBe("headers");
		expect(
			diagnosePlaybackFailure({
				hasRequestHeaders: false,
				audioRisky: true,
				notWebReady: false,
				isPlainHttp: false,
				pageProtocol: "https:",
				videoCodec: null,
			}),
		).toBe("audio-codec");
		expect(
			diagnosePlaybackFailure({
				hasRequestHeaders: false,
				audioRisky: false,
				notWebReady: false,
				isPlainHttp: false,
				pageProtocol: "https:",
				videoCodec: null,
			}),
		).toBe("cors-or-stream");
	});
});

import { describe, expect, it, vi } from "vitest";
import {
	buildCompanionProxyUrl,
	buildCompanionRemuxUrl,
	buildCompanionSubtitleUrl,
	buildPairLink,
	checkCompanionHealth,
	defaultCompanionUrlForPage,
	isLoopbackCompanionUrl,
	isMixedContentCompanion,
	normalizeServerUrl,
	parsePairUrl,
	probeWithCompanion,
	shutdownCompanion,
} from "./client.ts";

describe("companion URL helpers", () => {
	it("normalizes valid http(s) URLs and rejects invalid ones", () => {
		expect(normalizeServerUrl("http://192.168.1.10:11470/")).toBe(
			"http://192.168.1.10:11470",
		);
		expect(normalizeServerUrl("https://abc.trycloudflare.com///")).toBe(
			"https://abc.trycloudflare.com",
		);
		expect(normalizeServerUrl("ftp://bad")).toBeNull();
		expect(normalizeServerUrl("")).toBeNull();
		expect(normalizeServerUrl("not-a-url")).toBeNull();
	});

	it("detects mixed content for LAN http companion on https page", () => {
		expect(isMixedContentCompanion("http://192.168.1.5:11470", "https:")).toBe(
			true,
		);
		expect(
			isMixedContentCompanion("https://t.trycloudflare.com", "https:"),
		).toBe(false);
		expect(isMixedContentCompanion("http://127.0.0.1:11470", "https:")).toBe(
			false,
		);
		expect(isMixedContentCompanion("http://192.168.1.5:11470", "http:")).toBe(
			false,
		);
	});

	it("auto-picks the LAN companion URL and parses/builds 1-tap pair links", () => {
		expect(isLoopbackCompanionUrl("http://127.0.0.1:11470")).toBe(true);
		expect(isLoopbackCompanionUrl("http://localhost:11470")).toBe(true);
		expect(isLoopbackCompanionUrl("http://192.168.29.201:11470")).toBe(false);

		expect(
			defaultCompanionUrlForPage("http://localhost:5174/settings/server"),
		).toBe("http://127.0.0.1:11470");
		expect(
			defaultCompanionUrlForPage("http://192.168.29.201:5174/settings/server"),
		).toBe("http://192.168.29.201:11470");

		expect(
			parsePairUrl("http://192.168.29.201:11470/pair?token=abc123"),
		).toEqual({ url: "http://192.168.29.201:11470", token: "abc123" });

		const magic = buildPairLink(
			"http://192.168.29.201:5174",
			"http://192.168.29.201:11470",
			"abc123",
		);
		expect(magic).toBe(
			"http://192.168.29.201:5174/settings/server?companion=http%3A%2F%2F192.168.29.201%3A11470&autoconnect=1#token=abc123",
		);
		expect(parsePairUrl(magic!)).toEqual({
			url: "http://192.168.29.201:11470",
			token: "abc123",
		});
	});

	it("builds proxy, remux, and subtitle URLs with token and headers", () => {
		const config = { url: "http://127.0.0.1:11470", token: "tok123" };
		const proxy = buildCompanionProxyUrl(config, "https://cdn.test/a.m3u8", {
			referer: "https://ref.test",
		});
		expect(proxy).toContain("/proxy?");
		expect(proxy).toContain("token=tok123");
		expect(proxy).toContain("headers=");

		const remux = buildCompanionRemuxUrl(config, {
			mediaUrl: "https://cdn.test/movie.mkv",
			audioIndex: 1,
			start: 42.5,
			sessionId: "sess-1",
			videoCodec: "h264",
		});
		expect(remux).toContain("/remux?");
		expect(remux).toContain("audio=1");
		expect(remux).toContain("start=42.50");
		expect(remux).toContain("session=sess-1");
		expect(remux).toContain("vcodec=h264");

		const sub = buildCompanionSubtitleUrl(
			config,
			"https://cdn.test/movie.mkv",
			2,
		);
		expect(sub).toContain("/subtitle?");
		expect(sub).toContain("index=2");
	});
});

describe("companion API calls", () => {
	it("checks /health and returns parsed response", async () => {
		const fakeFetch = vi.fn(async () =>
			Response.json({
				ok: true,
				os: "macos",
				ffmpeg: true,
				ffprobe: true,
				activeJobs: 1,
				version: "1.0.0",
			}),
		);
		const result = await checkCompanionHealth(
			"http://127.0.0.1:11470",
			fakeFetch as unknown as typeof fetch,
		);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.health.os).toBe("macos");
			expect(result.health.ffmpeg).toBe(true);
			expect(result.health.activeJobs).toBe(1);
		}
	});

	it("probes media with pairing token header", async () => {
		const fakeFetch = vi.fn(async () =>
			Response.json({
				ok: true,
				videoCodec: "h264",
				videoWidth: 1920,
				videoHeight: 1080,
				duration: 120,
				formatName: "matroska",
				audioTracks: [
					{
						index: 0,
						streamIndex: 1,
						language: "hin",
						title: "Hindi",
						codec: "ac3",
						channels: 6,
						channelLayout: "5.1",
						default: true,
						original: true,
						browserSafe: false,
					},
				],
				subtitleTracks: [],
			}),
		);
		const probed = await probeWithCompanion(
			{ url: "http://127.0.0.1:11470", token: "secret" },
			"https://cdn.test/movie.mkv",
			{ referer: "https://ref.test" },
			{ fetchImpl: fakeFetch as unknown as typeof fetch },
		);
		expect(probed?.audioTracks[0]?.language).toBe("hin");
		expect(fakeFetch).toHaveBeenCalledWith(
			"http://127.0.0.1:11470/probe",
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("handles /shutdown token auth failure and success", async () => {
		const unauthorized = vi.fn(async () => new Response("", { status: 401 }));
		const fail = await shutdownCompanion(
			{ url: "http://127.0.0.1:11470", token: "bad" },
			unauthorized as unknown as typeof fetch,
		);
		expect(fail).toEqual({ ok: false, error: "Invalid pairing token" });

		const okFetch = vi.fn(async () =>
			Response.json({ ok: true, stopping: true, killedJobs: 2 }),
		);
		const ok = await shutdownCompanion(
			{ url: "http://127.0.0.1:11470", token: "good" },
			okFetch as unknown as typeof fetch,
		);
		expect(ok).toEqual({ ok: true, killedJobs: 2 });
	});
});

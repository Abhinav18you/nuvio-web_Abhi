import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isHlsManifest, rewriteM3u8 } from "./hls-rewrite.ts";
import {
	buildHlsArgs,
	buildRemuxArgs,
	checkBinary,
	ProbeCache,
	parseProbeOutput,
	resolveBinary,
} from "./media.ts";
import { ProcessRegistry } from "./process-registry.ts";
import {
	extractToken,
	formatFfmpegHeaders,
	isBlockedIp,
	sanitizeForwardHeaders,
	validateMediaUrl,
	verifyToken,
} from "./security.ts";
import { type CompanionServerHandle, createCompanionServer } from "./server.ts";

describe("companion security helpers", () => {
	it("verifies pairing tokens in constant time", () => {
		expect(verifyToken("abc123", "abc123")).toBe(true);
		expect(verifyToken("abc124", "abc123")).toBe(false);
		expect(verifyToken("short", "much-longer-token")).toBe(false);
		expect(verifyToken(null, "abc123")).toBe(false);
	});

	it("extracts tokens from header, bearer auth, or query string", () => {
		const url = new URL("http://127.0.0.1:11470/proxy?token=query-tok");
		expect(extractToken({ "x-nuvio-token": "hdr-tok" }, url)).toBe("hdr-tok");
		expect(extractToken({ authorization: "Bearer bar-tok" }, url)).toBe(
			"bar-tok",
		);
		expect(extractToken({}, url)).toBe("query-tok");
	});

	it("sanitizes forwarded headers and blocks CRLF injection", () => {
		const clean = sanitizeForwardHeaders({
			Referer: "https://example.com/watch",
			"User-Agent": "TestAgent/1.0",
			"X-Evil": "drop-me",
			Cookie: "bad\r\ninjected: 1",
		});
		expect(clean).toEqual({
			referer: "https://example.com/watch",
			"user-agent": "TestAgent/1.0",
		});
		expect(formatFfmpegHeaders(clean)).toBe(
			"referer: https://example.com/watch\r\nuser-agent: TestAgent/1.0\r\n",
		);
	});

	it("blocks non-http schemes, metadata IPs, and loopback by default", async () => {
		expect(isBlockedIp("169.254.169.254")).toBe(true);
		expect(isBlockedIp("127.0.0.1")).toBe(true);
		expect(isBlockedIp("127.0.0.1", true)).toBe(false);
		expect(isBlockedIp("::1")).toBe(true);
		expect(isBlockedIp("fe80::1")).toBe(true);
		expect(isBlockedIp("8.8.8.8")).toBe(false);

		await expect(validateMediaUrl("file:///etc/passwd")).rejects.toThrow();
		await expect(
			validateMediaUrl("http://169.254.169.254/latest/meta-data/"),
		).rejects.toThrow();
		await expect(
			validateMediaUrl("http://127.0.0.1:8080/video.mp4"),
		).rejects.toThrow();
		await expect(
			validateMediaUrl("http://127.0.0.1:8080/video.mp4", {
				allowLoopback: true,
			}),
		).resolves.toBeInstanceOf(URL);
	});
});

describe("companion HLS manifest rewriter", () => {
	it("detects HLS manifests by content-type or extension", () => {
		expect(isHlsManifest("https://cdn.test/master.m3u8", null)).toBe(true);
		expect(
			isHlsManifest("https://cdn.test/stream", "application/vnd.apple.mpegurl"),
		).toBe(true);
		expect(isHlsManifest("https://cdn.test/movie.mp4", "video/mp4")).toBe(
			false,
		);
	});

	it("rewrites segments, keys, maps, and audio renditions through /proxy", () => {
		const input = [
			"#EXTM3U",
			'#EXT-X-KEY:METHOD=AES-128,URI="enc.key"',
			'#EXT-X-MAP:URI="init.mp4"',
			'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Hindi",LANGUAGE="hi",URI="audio/hi.m3u8"',
			"#EXTINF:6.0,",
			"seg0.ts",
			"https://other.cdn/seg1.ts",
		].join("\n");

		const out = rewriteM3u8(input, {
			baseUrl: "https://media.example.com/hls/master.m3u8",
			proxyBaseUrl: "http://192.168.1.50:11470",
			token: "secret",
			headers: { referer: "https://origin.example.com" },
		});

		expect(out).toContain("http://192.168.1.50:11470/proxy?url=");
		expect(out).toContain(
			encodeURIComponent("https://media.example.com/hls/enc.key"),
		);
		expect(out).toContain(
			encodeURIComponent("https://media.example.com/hls/init.mp4"),
		);
		expect(out).toContain(
			encodeURIComponent("https://media.example.com/hls/audio/hi.m3u8"),
		);
		expect(out).toContain(
			encodeURIComponent("https://media.example.com/hls/seg0.ts"),
		);
		expect(out).toContain(encodeURIComponent("https://other.cdn/seg1.ts"));
		expect(out).toContain("token=secret");
		expect(out).toContain("headers=");
	});
});

describe("companion media helpers and process registry", () => {
	it("parses ffprobe JSON output and caches results", () => {
		const parsed = parseProbeOutput({
			format: { duration: "7200.5", format_name: "matroska,webm" },
			streams: [
				{
					index: 0,
					codec_type: "video",
					codec_name: "h264",
					width: 1920,
					height: 1080,
				},
				{
					index: 1,
					codec_type: "audio",
					codec_name: "ac3",
					channels: 6,
					channel_layout: "5.1(side)",
					disposition: { default: 1, original: 1 },
					tags: { language: "hin", title: "Hindi Surround" },
				},
				{
					index: 2,
					codec_type: "audio",
					codec_name: "aac",
					channels: 2,
					tags: { language: "eng" },
				},
				{
					index: 3,
					codec_type: "subtitle",
					codec_name: "subrip",
					tags: { language: "eng", title: "English" },
				},
			],
		});

		expect(parsed.duration).toBe(7200.5);
		expect(parsed.videoCodec).toBe("h264");
		expect(parsed.audioTracks).toHaveLength(2);
		expect(parsed.audioTracks[0]).toMatchObject({
			index: 0,
			language: "hin",
			codec: "ac3",
			channels: 6,
			browserSafe: false,
		});
		expect(parsed.audioTracks[1]).toMatchObject({
			index: 1,
			language: "eng",
			codec: "aac",
			channels: 2,
			browserSafe: true,
		});
		expect(parsed.subtitleTracks[0]?.textBased).toBe(true);

		const cache = new ProbeCache();
		cache.set("https://x.test/a.mkv", { referer: "https://r.test" }, parsed);
		expect(
			cache.get("https://x.test/a.mkv", { referer: "https://r.test" }),
		).toEqual(parsed);
	});

	it("builds copy-first FFmpeg remux args and OS-appropriate fallbacks", () => {
		const copy = buildRemuxArgs({
			url: "https://cdn.test/movie.mkv",
			headers: { referer: "https://site.test" },
			audioIndex: 1,
			start: 120.5,
			videoCodec: "h264",
			audioCodec: "ac3",
			audioChannels: 6,
			allowHevcCopy: false,
			os: "macos",
		});
		expect(copy.videoMode).toBe("copy");
		expect(copy.audioMode).toBe("transcode");
		expect(copy.args).toContain("-ss");
		expect(copy.args).toContain("120.500");
		expect(copy.args).toContain("0:a:1?");
		expect(copy.args).toContain("-c:v");
		expect(copy.args).toContain("copy");
		expect(copy.args).toContain("-c:a");
		expect(copy.args).toContain("aac");

		const macHevc = buildRemuxArgs({
			url: "https://cdn.test/movie.mkv",
			audioIndex: 0,
			start: 0,
			videoCodec: "hevc",
			audioCodec: "aac",
			audioChannels: 2,
			allowHevcCopy: false,
			os: "macos",
		});
		expect(macHevc.videoMode).toBe("transcode");
		expect(macHevc.audioMode).toBe("copy");
		expect(macHevc.args).toContain("h264_videotoolbox");

		const linuxHevc = buildRemuxArgs({
			url: "https://cdn.test/movie.mkv",
			audioIndex: 0,
			start: 0,
			videoCodec: "hevc",
			audioCodec: "aac",
			audioChannels: 2,
			allowHevcCopy: false,
			os: "linux",
		});
		expect(linuxHevc.args).toContain("libx264");

		const forcedH264 = buildRemuxArgs({
			url: "https://cdn.test/movie.mkv",
			audioIndex: 0,
			start: 0,
			videoCodec: "hevc",
			audioCodec: "aac",
			audioChannels: 2,
			allowHevcCopy: true,
			forceVideoTranscode: true,
			os: "macos",
		});
		expect(forcedH264.videoMode).toBe("transcode");
		expect(forcedH264.videoEncoder).toBe("videotoolbox");
		expect(forcedH264.args).toContain("h264_videotoolbox");
		// Never force -level:v 4.1 (rejects 4K with VideoToolbox -12902).
		expect(forcedH264.args).not.toContain("-level:v");
		expect(forcedH264.args).toContain(
			"scale='trunc(min(1920,iw)/2)*2':-2:flags=fast_bilinear,format=yuv420p",
		);

		const macSoftwareFallback = buildHlsArgs(
			{
				url: "https://cdn.test/4k.mkv",
				audioIndex: 0,
				start: 0,
				videoCodec: "hevc",
				audioCodec: "aac",
				audioChannels: 2,
				allowHevcCopy: false,
				videoEncoder: "libx264",
				os: "macos",
			},
			"/tmp/nuvio-hls-test",
		);
		expect(macSoftwareFallback.videoEncoder).toBe("libx264");
		expect(macSoftwareFallback.args).toContain("libx264");
		expect(macSoftwareFallback.args).not.toContain("-level:v");
	});

	it("tracks and kills child processes by session and on killAll", async () => {
		const registry = new ProcessRegistry();
		const child1 = spawn(process.execPath, [
			"-e",
			"setTimeout(() => {}, 10000)",
		]);
		const child2 = spawn(process.execPath, [
			"-e",
			"setTimeout(() => {}, 10000)",
		]);
		registry.register("ffmpeg", child1, { sessionId: "s1" });
		registry.register("ffmpeg", child2, { sessionId: "s2" });
		expect(registry.activeCount).toBe(2);

		expect(registry.killBySession("s1")).toBe(1);
		expect(registry.activeCount).toBe(1);
		expect(registry.killAll()).toBe(1);
		expect(registry.activeCount).toBe(0);
	});
});

describe("companion HTTP server integration", () => {
	let upstream: http.Server;
	let upstreamPort = 0;
	let lastReferer: string | undefined;
	let companion: CompanionServerHandle;

	beforeAll(async () => {
		upstream = http.createServer((req, res) => {
			lastReferer = req.headers.referer;
			if (req.url === "/master.m3u8") {
				res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
				res.end("#EXTM3U\n#EXTINF:4,\nseg0.ts\n");
				return;
			}
			if (req.url === "/video.bin") {
				const data = Buffer.from("0123456789abcdef");
				const range = req.headers.range;
				if (range === "bytes=0-3") {
					res.writeHead(206, {
						"content-type": "video/mp4",
						"content-range": `bytes 0-3/${data.length}`,
						"content-length": "4",
						"accept-ranges": "bytes",
					});
					res.end(data.subarray(0, 4));
					return;
				}
				res.writeHead(200, {
					"content-type": "video/mp4",
					"content-length": String(data.length),
				});
				res.end(data);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) =>
			upstream.listen(0, "127.0.0.1", () => resolve()),
		);
		upstreamPort = (upstream.address() as { port: number }).port;

		companion = await createCompanionServer({
			host: "127.0.0.1",
			port: 0,
			token: "test-token",
			allowLoopback: true,
			skipDns: true,
		});
	});

	afterAll(async () => {
		await companion.shutdown();
		await new Promise<void>((resolve) => upstream.close(() => resolve()));
	});

	it("serves /health without auth", async () => {
		const res = await fetch(`http://127.0.0.1:${companion.port}/health`);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({ ok: true, activeJobs: 0 });
	});

	it("serves a friendly HTML landing page on / without leaking the token", async () => {
		const res = await fetch(`http://127.0.0.1:${companion.port}/`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/html");
		const html = await res.text();
		expect(html).toContain("Nuvio Companion Online");
		expect(html).not.toContain("test-token");

		const fav = await fetch(`http://127.0.0.1:${companion.port}/favicon.ico`);
		expect(fav.status).toBe(204);
	});

	it("redirects valid /pair?token=... straight to Nuvio Web and shows HTML error when invalid", async () => {
		const bad = await fetch(
			`http://127.0.0.1:${companion.port}/pair?token=wrong`,
		);
		expect(bad.status).toBe(401);
		expect(bad.headers.get("content-type")).toContain("text/html");
		expect(await bad.text()).toContain("Invalid or missing pairing token");

		const good = await fetch(
			`http://127.0.0.1:${companion.port}/pair?token=test-token&web=${encodeURIComponent("http://192.168.1.10:5174")}`,
			{ redirect: "manual" },
		);
		expect(good.status).toBe(302);
		const location = good.headers.get("location") ?? "";
		expect(location).toContain("http://192.168.1.10:5174/settings/server?");
		expect(location).toContain("token=test-token");
		expect(location).toContain("autoconnect=1");
	});

	it("rejects unauthorized requests to protected endpoints", async () => {
		const proxyRes = await fetch(
			`http://127.0.0.1:${companion.port}/proxy?url=http://127.0.0.1:${upstreamPort}/video.bin`,
		);
		expect(proxyRes.status).toBe(401);

		const shutdownRes = await fetch(
			`http://127.0.0.1:${companion.port}/shutdown`,
			{ method: "POST", headers: { "x-nuvio-token": "wrong" } },
		);
		expect(shutdownRes.status).toBe(401);
	});

	it("proxies ranges with forwarded headers and rewrites HLS manifests", async () => {
		const headersParam = encodeURIComponent(
			JSON.stringify({ referer: "https://example.org" }),
		);
		const rangeRes = await fetch(
			`http://127.0.0.1:${companion.port}/proxy?url=${encodeURIComponent(`http://127.0.0.1:${upstreamPort}/video.bin`)}&token=test-token&headers=${headersParam}`,
			{ headers: { range: "bytes=0-3" } },
		);
		expect(rangeRes.status).toBe(206);
		expect(await rangeRes.text()).toBe("0123");
		expect(lastReferer).toBe("https://example.org");
		expect(rangeRes.headers.get("access-control-allow-origin")).toBe("*");

		const hlsRes = await fetch(
			`http://127.0.0.1:${companion.port}/proxy?url=${encodeURIComponent(`http://127.0.0.1:${upstreamPort}/master.m3u8`)}&token=test-token`,
		);
		expect(hlsRes.status).toBe(200);
		const text = await hlsRes.text();
		expect(text).toContain("/proxy?url=");
		expect(text).toContain("seg0.ts");
	});

	it("terminates cleanly on POST /shutdown with a valid pairing token", async () => {
		let stopped = false;
		const ephemeral = await createCompanionServer({
			host: "127.0.0.1",
			port: 0,
			token: "kill-me",
			allowLoopback: true,
			onShutdown: () => {
				stopped = true;
			},
		});
		const res = await fetch(`http://127.0.0.1:${ephemeral.port}/shutdown`, {
			method: "POST",
			headers: { "x-nuvio-token": "kill-me" },
		});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body).toMatchObject({ ok: true, stopping: true });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(stopped).toBe(true);
	});

	it.skipIf(!(checkBinary("ffmpeg") && checkBinary("ffprobe")))(
		"probes and remuxes a real dual-audio (hin + eng) MKV end-to-end",
		async () => {
			const dir = mkdtempSync(path.join(tmpdir(), "nuvio-companion-test-"));
			const samplePath = path.join(dir, "dual.mkv");
			let mediaServer: http.Server | null = null;
			try {
				const gen = spawnSync(
					resolveBinary("ffmpeg"),
					[
						"-y",
						"-hide_banner",
						"-loglevel",
						"error",
						"-f",
						"lavfi",
						"-i",
						"testsrc=duration=1:size=160x90:rate=10",
						"-f",
						"lavfi",
						"-i",
						"sine=frequency=440:duration=1",
						"-f",
						"lavfi",
						"-i",
						"sine=frequency=880:duration=1",
						"-map",
						"0:v:0",
						"-map",
						"1:a:0",
						"-map",
						"2:a:0",
						"-c:v",
						"libx264",
						"-c:a",
						"aac",
						"-metadata:s:a:0",
						"language=hin",
						"-metadata:s:a:0",
						"title=Hindi",
						"-metadata:s:a:1",
						"language=eng",
						"-metadata:s:a:1",
						"title=English",
						samplePath,
					],
					{ stdio: "ignore" },
				);
				expect(gen.status).toBe(0);
				const data = readFileSync(samplePath);
				mediaServer = http.createServer((_req, res) => {
					res.writeHead(200, {
						"content-type": "video/x-matroska",
						"content-length": String(data.length),
					});
					res.end(data);
				});
				await new Promise<void>((resolve) =>
					mediaServer!.listen(0, "127.0.0.1", () => resolve()),
				);
				const port = (mediaServer.address() as { port: number }).port;
				const mediaUrl = `http://127.0.0.1:${port}/dual.mkv`;

				const probeRes = await fetch(
					`http://127.0.0.1:${companion.port}/probe`,
					{
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-nuvio-token": "test-token",
						},
						body: JSON.stringify({ url: mediaUrl }),
					},
				);
				expect(probeRes.status).toBe(200);
				const probed = (await probeRes.json()) as {
					ok: boolean;
					audioTracks: Array<{ language: string; title: string }>;
				};
				expect(probed.ok).toBe(true);
				expect(probed.audioTracks.map((t) => t.language)).toEqual([
					"hin",
					"eng",
				]);

				const remuxRes = await fetch(
					`http://127.0.0.1:${companion.port}/remux?url=${encodeURIComponent(mediaUrl)}&audio=1&session=e2e-1&token=test-token`,
				);
				expect(remuxRes.status).toBe(200);
				expect(remuxRes.headers.get("content-type")).toBe("video/mp4");
				const bytes = new Uint8Array(await remuxRes.arrayBuffer());
				expect(bytes.byteLength).toBeGreaterThan(1000);
				// fMP4 starts with ftyp box.
				const boxType = new TextDecoder().decode(bytes.subarray(4, 8));
				expect(boxType).toBe("ftyp");

				const hlsRes = await fetch(
					`http://127.0.0.1:${companion.port}/hls/hlse2e/index.m3u8?url=${encodeURIComponent(mediaUrl)}&audio=1&token=test-token`,
				);
				expect(hlsRes.status).toBe(200);
				expect(hlsRes.headers.get("content-type")).toContain(
					"application/vnd.apple.mpegurl",
				);
				const m3u8 = await hlsRes.text();
				expect(m3u8).toContain("#EXTM3U");
				expect(m3u8).toContain("seg_00000.ts?token=test-token");

				const segRes = await fetch(
					`http://127.0.0.1:${companion.port}/hls/hlse2e/seg_00000.ts?token=test-token`,
				);
				expect(segRes.status).toBe(200);
				expect(segRes.headers.get("content-type")).toBe("video/mp2t");
				expect((await segRes.arrayBuffer()).byteLength).toBeGreaterThan(1000);

				// Path traversal rejected.
				const badSeg = await fetch(
					`http://127.0.0.1:${companion.port}/hls/hlse2e/..%2Findex.m3u8?token=test-token`,
				);
				expect(badSeg.status).toBe(404);
			} finally {
				mediaServer?.close();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!(checkBinary("ffmpeg") && checkBinary("ffprobe")))(
		"transcodes a 4K 10-bit HEVC MKV to HLS without VideoToolbox -12902 errors",
		async () => {
			const dir = mkdtempSync(path.join(tmpdir(), "nuvio-companion-4k-"));
			const samplePath = path.join(dir, "uhd10.mkv");
			let mediaServer: http.Server | null = null;
			try {
				const gen = spawnSync(
					resolveBinary("ffmpeg"),
					[
						"-y",
						"-hide_banner",
						"-loglevel",
						"error",
						"-f",
						"lavfi",
						"-i",
						"testsrc=duration=0.5:size=3840x2160:rate=24,format=yuv420p10le",
						"-f",
						"lavfi",
						"-i",
						"sine=frequency=440:duration=0.5",
						"-c:v",
						"libx265",
						"-preset",
						"ultrafast",
						"-x265-params",
						"log-level=error",
						"-c:a",
						"aac",
						samplePath,
					],
					{ stdio: "ignore" },
				);
				expect(gen.status).toBe(0);
				const data = readFileSync(samplePath);
				mediaServer = http.createServer((_req, res) => {
					res.writeHead(200, {
						"content-type": "video/x-matroska",
						"content-length": String(data.length),
					});
					res.end(data);
				});
				await new Promise<void>((resolve) =>
					mediaServer!.listen(0, "127.0.0.1", () => resolve()),
				);
				const port = (mediaServer.address() as { port: number }).port;
				const mediaUrl = `http://127.0.0.1:${port}/uhd10.mkv`;

				const hlsRes = await fetch(
					`http://127.0.0.1:${companion.port}/hls/hls4k/index.m3u8?url=${encodeURIComponent(mediaUrl)}&vcodec=hevc&token=test-token`,
				);
				expect(hlsRes.status).toBe(200);
				const m3u8 = await hlsRes.text();
				expect(m3u8).toContain("seg_00000.ts?token=test-token");

				const segRes = await fetch(
					`http://127.0.0.1:${companion.port}/hls/hls4k/seg_00000.ts?token=test-token`,
				);
				expect(segRes.status).toBe(200);
				expect((await segRes.arrayBuffer()).byteLength).toBeGreaterThan(500);
			} finally {
				mediaServer?.close();
				rmSync(dir, { recursive: true, force: true });
			}
		},
		25_000,
	);
});

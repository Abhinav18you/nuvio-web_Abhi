import { spawn } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import process from "node:process";
import { mediaDetail } from "./diagnostics.ts";
import { readJsonBody, writeJson } from "./http.ts";
import {
	buildRemuxArgs,
	buildSubtitleArgs,
	ProbeCache,
	resolveBinary,
	runProbe,
} from "./media.ts";
import {
	parseHeadersParam,
	sanitizeForwardHeaders,
	validateMediaUrl,
} from "./security.ts";

import type { RequestContext } from "./server.ts";
export async function handleProbe(ctx: RequestContext): Promise<void> {
	try {
		const body = await readJsonBody(ctx.req);
		const checked = await validateMediaUrl(body.url as string | undefined, {
			allowLoopback: ctx.allowLoopback,
			skipDns: ctx.skipDns,
		});
		const headers = sanitizeForwardHeaders(body.headers);
		const probed = await runProbe(checked.toString(), headers, {
			registry: ctx.registry,
			cache: ctx.probeCache,
			deep: body.deep === true,
		});
		writeJson(ctx.res, 200, probed, ctx.cors);
	} catch (error) {
		const message =
			mediaDetail(error instanceof Error ? error.message : "Probe failed") ||
			"Probe failed";
		process.stderr.write(`[probe] ${message}\n`);
		const status =
			message.includes("blocked") ||
			message.includes("Missing") ||
			message.includes("Invalid") ||
			message.includes("Only http")
				? 400
				: 502;
		writeJson(ctx.res, status, { ok: false, error: message }, ctx.cors);
	}
}

async function handleHlsPlaylist(
	ctx: RequestContext,
	sessionId: string,
): Promise<void> {
	const rawUrl = ctx.url.searchParams.get("url");
	const forward = parseHeadersParam(ctx.url.searchParams.get("headers"));
	const audioIndex = Number(ctx.url.searchParams.get("audio")) || 0;
	const start = Number(ctx.url.searchParams.get("start")) || 0;
	const forceVideoTranscode = forceTranscode(ctx.url);

	let checked: URL;
	try {
		checked = await validateMediaUrl(rawUrl, {
			allowLoopback: ctx.allowLoopback,
			skipDns: ctx.skipDns,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "Invalid URL";
		writeJson(ctx.res, 400, { ok: false, error: message }, ctx.cors);
		return;
	}

	const probed =
		ctx.probeCache.get(checked.toString(), forward) ??
		(await ctx.probeCache.pending
			.get(ProbeCache.keyFor(checked.toString(), forward))
			?.catch(() => null));
	const audioTrack = probed?.audioTracks.find((t) => t.index === audioIndex);
	if (ctx.res.destroyed) {
		return;
	}
	if (probed && !audioTrack && audioIndex > 0) {
		writeJson(
			ctx.res,
			400,
			{ ok: false, error: "Selected audio track is unavailable" },
			ctx.cors,
		);
		return;
	}
	const multi =
		ctx.url.searchParams.get("multi") === "1" &&
		probed &&
		probed.audioTracks.length <= 8;
	const started = await ctx.hlsManager.ensureSession(sessionId, {
		audioTracks: multi ? probed.audioTracks : undefined,
		url: checked.toString(),
		headers: forward,
		audioIndex,
		start,
		videoCodec:
			ctx.url.searchParams.get("vcodec") ?? probed?.videoCodec ?? null,
		audioCodec: audioTrack?.codec ?? null,
		audioChannels: audioTrack?.channels ?? null,
		allowHevcCopy: ctx.url.searchParams.get("hevc") === "1",
		forceVideoTranscode,
		os: ctx.os,
	});
	if (!started.ok) {
		writeJson(
			ctx.res,
			started.status,
			{ ok: false, error: started.error, progress: started.progress },
			ctx.cors,
		);
		return;
	}
	servePlaylist(ctx, sessionId, "index.m3u8");
}

function servePlaylist(
	ctx: RequestContext,
	sessionId: string,
	name: string,
): void {
	const failure = ctx.hlsManager.failure(sessionId);
	if (failure) {
		writeJson(ctx.res, 502, { ok: false, error: failure }, ctx.cors);
		return;
	}
	const playlist = ctx.hlsManager.readPlaylist(sessionId, ctx.token, name);
	if (!playlist) {
		writeJson(
			ctx.res,
			404,
			{ ok: false, error: "Playlist expired or unavailable" },
			ctx.cors,
		);
		return;
	}
	ctx.res.writeHead(200, {
		...ctx.cors,
		"content-type": "application/vnd.apple.mpegurl; charset=utf-8",
		"cache-control": "no-store",
	});
	ctx.res.end(playlist);
}

function handleHlsSegment(
	ctx: RequestContext,
	sessionId: string,
	filename: string,
): void {
	const segmentPath = ctx.hlsManager.resolveSegmentPath(sessionId, filename);
	if (!segmentPath) {
		writeJson(
			ctx.res,
			404,
			{ ok: false, error: "Segment not found" },
			ctx.cors,
		);
		return;
	}
	const stat = statSync(segmentPath);
	ctx.res.writeHead(200, {
		...ctx.cors,
		"content-type": filename.endsWith(".ts") ? "video/mp2t" : "video/mp4",
		"content-length": String(stat.size),
		"cache-control": "no-store",
	});
	createReadStream(segmentPath)
		.on("error", () => ctx.res.destroy())
		.pipe(ctx.res);
}

export async function handleRemux(ctx: RequestContext): Promise<void> {
	const rawUrl = ctx.url.searchParams.get("url");
	const forward = parseHeadersParam(ctx.url.searchParams.get("headers"));
	const sessionId = ctx.url.searchParams.get("session")?.trim() || null;
	const audioIndex = Number(ctx.url.searchParams.get("audio")) || 0;
	const start = Number(ctx.url.searchParams.get("start")) || 0;
	const allowHevcCopy = ctx.url.searchParams.get("hevc") === "1";
	const forceVideoTranscode = forceTranscode(ctx.url);

	let checked: URL;
	try {
		checked = await validateMediaUrl(rawUrl, {
			allowLoopback: ctx.allowLoopback,
			skipDns: ctx.skipDns,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "Invalid URL";
		writeJson(ctx.res, 400, { ok: false, error: message }, ctx.cors);
		return;
	}

	if (sessionId) {
		ctx.registry.killBySession(sessionId);
	}

	const probed =
		ctx.probeCache.get(checked.toString(), forward) ??
		(await ctx.probeCache.pending
			.get(ProbeCache.keyFor(checked.toString(), forward))
			?.catch(() => null));
	const audioTrack = probed?.audioTracks.find((t) => t.index === audioIndex);
	const plan = buildRemuxArgs({
		url: checked.toString(),
		headers: forward,
		audioIndex,
		start,
		videoCodec:
			ctx.url.searchParams.get("vcodec") ?? probed?.videoCodec ?? null,
		audioCodec: audioTrack?.codec ?? null,
		audioChannels: audioTrack?.channels ?? null,
		allowHevcCopy,
		forceVideoTranscode,
		os: ctx.os,
	});

	const proc = spawn(resolveBinary("ffmpeg"), plan.args, {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	const jobId = ctx.registry.register("ffmpeg", proc, { sessionId });

	const cleanup = () => {
		ctx.registry.kill(jobId);
	};
	ctx.req.once("aborted", cleanup);
	ctx.res.once("close", cleanup);

	const stderrChunks: Buffer[] = [];
	proc.stderr.on("data", (chunk: Buffer) => {
		if (stderrChunks.length < 16) {
			stderrChunks.push(chunk);
		}
	});

	ctx.res.writeHead(200, {
		...ctx.cors,
		"content-type": "video/mp4",
		"cache-control": "no-store",
		"x-nuvio-remux-mode": `v:${plan.videoMode},a:${plan.audioMode}`,
	});

	proc.stdout.pipe(ctx.res);
	proc.once("error", () => {
		if (!ctx.res.headersSent) {
			writeJson(
				ctx.res,
				502,
				{ ok: false, error: "FFmpeg failed to start" },
				ctx.cors,
			);
		} else {
			ctx.res.destroy();
		}
	});
	proc.once("close", (code) => {
		ctx.req.removeListener("aborted", cleanup);
		ctx.res.removeListener("close", cleanup);
		if (code && code !== 0 && code !== 255) {
			const detail = Buffer.concat(stderrChunks).toString("utf8").trim();
			if (detail) {
				process.stderr.write(
					`[remux] ffmpeg exit ${code}: ${mediaDetail(detail)}\n`,
				);
			}
		}
		if (!ctx.res.writableEnded) {
			ctx.res.end();
		}
	});
}

export async function handleSubtitle(ctx: RequestContext): Promise<void> {
	const rawUrl = ctx.url.searchParams.get("url");
	const forward = parseHeadersParam(ctx.url.searchParams.get("headers"));
	const index = Number(ctx.url.searchParams.get("index") ?? "0") || 0;
	let checked: URL;
	try {
		checked = await validateMediaUrl(rawUrl, {
			allowLoopback: ctx.allowLoopback,
			skipDns: ctx.skipDns,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "Invalid URL";
		writeJson(ctx.res, 400, { ok: false, error: message }, ctx.cors);
		return;
	}
	const proc = spawn(
		resolveBinary("ffmpeg"),
		buildSubtitleArgs(checked.toString(), forward, index),
		{ stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
	);
	const jobId = ctx.registry.register("ffmpeg", proc, { maxRuntimeMs: 60_000 });
	const stderrChunks: Buffer[] = [];
	proc.stderr.on("data", (chunk: Buffer) => {
		if (stderrChunks.length < 16) {
			stderrChunks.push(chunk);
		}
	});
	const cleanup = () => ctx.registry.kill(jobId);
	ctx.req.once("aborted", cleanup);
	ctx.res.once("close", cleanup);
	ctx.res.writeHead(200, {
		...ctx.cors,
		"content-type": "text/vtt; charset=utf-8",
		"cache-control": "no-store",
	});
	proc.stdout.pipe(ctx.res);
	proc.once("close", (code) => {
		ctx.req.removeListener("aborted", cleanup);
		ctx.res.removeListener("close", cleanup);
		if (code && code !== 0 && code !== 255) {
			const detail = Buffer.concat(stderrChunks).toString("utf8").trim();
			if (detail) {
				process.stderr.write(
					`[subtitle] ffmpeg exit ${code}: ${mediaDetail(detail)}\n`,
				);
			}
		}
		if (!ctx.res.writableEnded) {
			ctx.res.end();
		}
	});
}

export async function routeHls(ctx: RequestContext, path: string) {
	const hlsMatch = path.match(/^\/hls\/([a-zA-Z0-9_-]{1,64})\/([^/]+)$/);
	if (hlsMatch?.[2] === "close" && ctx.req.method === "POST") {
		ctx.hlsManager.remove(hlsMatch[1]);
		ctx.res.writeHead(204, ctx.cors);
		ctx.res.end();
		return true;
	}
	if (hlsMatch && ctx.req.method === "GET") {
		const [, sessionId, file] = hlsMatch;
		if (file === "index.m3u8") {
			await handleHlsPlaylist(ctx, sessionId);
		} else if (/^track_\d\.m3u8$/.test(file)) {
			servePlaylist(ctx, sessionId, file);
		} else {
			handleHlsSegment(ctx, sessionId, file);
		}
		return true;
	}
	return false;
}
function forceTranscode(url: URL) {
	return (
		url.searchParams.get("vtranscode") === "1" ||
		url.searchParams.get("transcode") === "1"
	);
}

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { Readable } from "node:stream";
import { isHlsManifest, rewriteM3u8 } from "./hls-rewrite.ts";
import { mediaDetail } from "./diagnostics.ts";
import { HlsSessionManager } from "./hls-session.ts";
import { renderLandingPage } from "./landing.ts";
import {
	buildRemuxArgs,
	buildSubtitleArgs,
	checkBinary,
	detectOs,
	ProbeCache,
	resolveBinary,
	runProbe,
} from "./media.ts";
import { pairingWindow, savedPairingToken } from "./pairing.ts";
import { ProcessRegistry } from "./process-registry.ts";
import {
	corsHeaders,
	extractToken,
	parseHeadersParam,
	sanitizeForwardHeaders,
	validateMediaUrl,
	verifyToken,
} from "./security.ts";
import type { CompanionOs, HealthResponse } from "./types.ts";

export const COMPANION_VERSION = "1.1.0";
const DEFAULT_PORT = 11470;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const PASSED_PROXY_HEADERS = [
	"content-length",
	"content-range",
	"accept-ranges",
	"etag",
	"last-modified",
];

export interface CompanionOptions {
	port?: number;
	host?: string;
	token?: string;
	pairing?: ReturnType<typeof pairingWindow>;
	webPort?: number;
	allowLoopback?: boolean;
	skipDns?: boolean;
	onShutdown?: () => void;
}

export interface CompanionServerHandle {
	server: http.Server;
	port: number;
	token: string;
	registry: ProcessRegistry;
	shutdown: () => Promise<number>;
}

/** Detects the primary LAN IPv4 address for iPad / other-device pairing. */
export function detectLanIpv4(): string | null {
	const nets = networkInterfaces();
	const candidates: string[] = [];
	for (const entries of Object.values(nets)) {
		for (const entry of entries ?? []) {
			if (entry.family === "IPv4" && !entry.internal) {
				candidates.push(entry.address);
			}
		}
	}
	const rfc1918 = candidates.find(
		(ip) =>
			ip.startsWith("192.168.") ||
			ip.startsWith("10.") ||
			/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip),
	);
	return rfc1918 ?? candidates[0] ?? null;
}

function writeJson(
	res: ServerResponse,
	status: number,
	body: unknown,
	headers: Record<string, string>,
): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		...headers,
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
	});
	res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.byteLength;
			if (size > MAX_BODY_BYTES) {
				req.destroy();
				reject(new Error("Request body too large"));
				return;
			}
			chunks.push(chunk);
		});
		req.once("error", reject);
		req.once("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				const parsed = raw ? JSON.parse(raw) : {};
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					reject(new Error("JSON body must be an object"));
					return;
				}
				resolve(parsed as Record<string, unknown>);
			} catch {
				reject(new Error("Invalid JSON body"));
			}
		});
	});
}

function proxyBaseFromRequest(req: IncomingMessage): string {
	const proto =
		(req.headers["x-forwarded-proto"] as string | undefined)
			?.split(",")[0]
			.trim() || "http";
	const host =
		(req.headers["x-forwarded-host"] as string | undefined)
			?.split(",")[0]
			.trim() ||
		req.headers.host ||
		`127.0.0.1:${DEFAULT_PORT}`;
	return `${proto}://${host}`;
}

async function fetchWithSafeRedirects(
	rawUrl: string,
	headers: Record<string, string>,
	options: { allowLoopback: boolean; skipDns: boolean; method: string },
	signal: AbortSignal,
): Promise<{ response: Response; finalUrl: string }> {
	let target = rawUrl;
	let currentHeaders = { ...headers };
	for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
		// biome-ignore lint/performance/noAwaitInLoops: each redirect hop depends on the previous response Location
		const checked = await validateMediaUrl(target, {
			allowLoopback: options.allowLoopback,
			skipDns: options.skipDns,
		});
		const response = await fetch(checked.toString(), {
			method: options.method,
			headers: currentHeaders,
			redirect: "manual",
			signal,
		});
		const location = response.headers.get("location");
		if (response.status < 300 || response.status >= 400 || !location) {
			return { response, finalUrl: checked.toString() };
		}
		const next = new URL(location, checked);
		if (next.hostname !== checked.hostname) {
			delete currentHeaders.authorization;
			delete currentHeaders.cookie;
		}
		await response.body?.cancel().catch(() => undefined);
		target = next.toString();
	}
	throw new Error("Too many redirects");
}

function abortOnClose(
	req: IncomingMessage,
	res: ServerResponse,
): {
	signal: AbortSignal;
	dispose: () => void;
} {
	const controller = new AbortController();
	const abort = () => {
		if (!res.writableEnded) {
			controller.abort();
		}
	};
	req.once("aborted", abort);
	res.once("close", abort);
	return {
		signal: controller.signal,
		dispose: () => {
			req.removeListener("aborted", abort);
			res.removeListener("close", abort);
		},
	};
}

async function handleProxy(ctx: RequestContext): Promise<void> {
	const target = ctx.url.searchParams.get("url");
	const forward = parseHeadersParam(ctx.url.searchParams.get("headers"));
	const range = ctx.req.headers.range;
	if (typeof range === "string" && /^bytes=\d*-\d*$/.test(range)) {
		forward.range = range;
	}
	const watcher = abortOnClose(ctx.req, ctx.res);
	try {
		const { response, finalUrl } = await fetchWithSafeRedirects(
			target ?? "",
			forward,
			{
				allowLoopback: ctx.allowLoopback,
				skipDns: ctx.skipDns,
				method: ctx.req.method === "HEAD" ? "HEAD" : "GET",
			},
			watcher.signal,
		);
		const contentType = response.headers.get("content-type");
		if (ctx.req.method !== "HEAD" && isHlsManifest(finalUrl, contentType)) {
			const manifestText = await response.text();
			if (Buffer.byteLength(manifestText) > MAX_MANIFEST_BYTES) {
				writeJson(
					ctx.res,
					502,
					{ ok: false, error: "Manifest too large" },
					ctx.cors,
				);
				return;
			}
			const rewritten = rewriteM3u8(manifestText, {
				baseUrl: finalUrl,
				proxyBaseUrl: proxyBaseFromRequest(ctx.req),
				token: ctx.token,
				headers: parseHeadersParam(ctx.url.searchParams.get("headers")),
			});
			ctx.res.writeHead(response.status, {
				...ctx.cors,
				"content-type": "application/vnd.apple.mpegurl; charset=utf-8",
				"cache-control": "no-store",
			});
			ctx.res.end(rewritten);
			return;
		}
		const outHeaders: Record<string, string> = {
			...ctx.cors,
			"content-type": contentType || "application/octet-stream",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		};
		for (const name of PASSED_PROXY_HEADERS) {
			const value = response.headers.get(name);
			if (value) {
				outHeaders[name] = value;
			}
		}
		ctx.res.writeHead(response.status, outHeaders);
		if (ctx.req.method === "HEAD" || !response.body) {
			ctx.res.end();
			return;
		}
		const nodeStream = Readable.fromWeb(response.body as never);
		nodeStream.on("error", () => ctx.res.destroy());
		nodeStream.pipe(ctx.res);
	} catch (error) {
		if (!ctx.res.headersSent) {
			const message = error instanceof Error ? error.message : "Proxy failed";
			const status =
				message.includes("blocked") ||
				message.includes("Invalid") ||
				message.includes("Missing") ||
				message.includes("Only http")
					? 400
					: 502;
			writeJson(ctx.res, status, { ok: false, error: message }, ctx.cors);
		}
	} finally {
		watcher.dispose();
	}
}

async function handleProbe(ctx: RequestContext): Promise<void> {
	try {
		const body = await readJsonBody(ctx.req);
		const checked = await validateMediaUrl(body.url as string | undefined, {
			allowLoopback: ctx.allowLoopback,
			skipDns: ctx.skipDns,
		});
		const headers = sanitizeForwardHeaders(body.headers);
		const probed = await runProbe(
			checked.toString(),
			headers,
			ctx.registry,
			ctx.probeCache,
		);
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
	const audioIndex = Number(ctx.url.searchParams.get("audio") ?? "0") || 0;
	const start = Number(ctx.url.searchParams.get("start") ?? "0") || 0;
	const forceVideoTranscode = ctx.url.searchParams.get("vtranscode") === "1";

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

	const probed = ctx.probeCache.get(checked.toString(), forward);
	const audioTrack = probed?.audioTracks.find((t) => t.index === audioIndex);
	if (ctx.res.destroyed) return;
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
		allowHevcCopy: false,
		forceVideoTranscode,
		os: ctx.os,
	});
	if (!started.ok) {
		writeJson(
			ctx.res,
			started.status,
			{ ok: false, error: started.error },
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
		"content-type": "video/mp2t",
		"content-length": String(stat.size),
		"cache-control": "no-store",
	});
	createReadStream(segmentPath)
		.on("error", () => ctx.res.destroy())
		.pipe(ctx.res);
}

async function handleRemux(ctx: RequestContext): Promise<void> {
	const rawUrl = ctx.url.searchParams.get("url");
	const forward = parseHeadersParam(ctx.url.searchParams.get("headers"));
	const sessionId = ctx.url.searchParams.get("session")?.trim() || null;
	const audioIndex = Number(ctx.url.searchParams.get("audio") ?? "0") || 0;
	const start = Number(ctx.url.searchParams.get("start") ?? "0") || 0;
	const allowHevcCopy = ctx.url.searchParams.get("hevc") === "1";
	const forceVideoTranscode = ctx.url.searchParams.get("vtranscode") === "1";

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

	const probed = ctx.probeCache.get(checked.toString(), forward);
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

async function handleSubtitle(ctx: RequestContext): Promise<void> {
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

interface RequestContext {
	pairing?: ReturnType<typeof pairingWindow>;
	req: IncomingMessage;
	res: ServerResponse;
	url: URL;
	cors: Record<string, string>;
	token: string;
	os: CompanionOs;
	registry: ProcessRegistry;
	probeCache: ProbeCache;
	hlsManager: HlsSessionManager;
	webPort: number;
	allowLoopback: boolean;
	skipDns: boolean;
	hasFfmpeg: boolean;
	hasFfprobe: boolean;
	shutdown: () => Promise<number>;
}

function handleHealth(ctx: RequestContext): void {
	const body: HealthResponse = {
		ok: true,
		os: ctx.os,
		ffmpeg: ctx.hasFfmpeg,
		ffprobe: ctx.hasFfprobe,
		activeJobs: ctx.registry.activeCount,
		version: COMPANION_VERSION,
	};
	writeJson(ctx.res, 200, body, ctx.cors);
}

function requireAuth(ctx: RequestContext): boolean {
	const provided = extractToken(ctx.req.headers, ctx.url);
	if (verifyToken(provided, ctx.token)) {
		return true;
	}
	writeJson(
		ctx.res,
		401,
		{ ok: false, error: "Invalid or missing pairing token" },
		ctx.cors,
	);
	return false;
}

function writeHtml(
	res: ServerResponse,
	status: number,
	html: string,
	headers: Record<string, string>,
): void {
	res.writeHead(status, {
		...headers,
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
	});
	res.end(html);
}

function defaultWebUrl(req: IncomingMessage, webPort: number): string {
	const rawHost =
		(req.headers["x-forwarded-host"] as string | undefined)
			?.split(",")[0]
			.trim() ||
		req.headers.host ||
		`127.0.0.1:${DEFAULT_PORT}`;
	try {
		const parsed = new URL(`http://${rawHost}`);
		return `http://${parsed.hostname}:${webPort}`;
	} catch {
		return `http://127.0.0.1:${webPort}`;
	}
}

function resolvePairWebOrigin(raw: string | null, fallback: string): string {
	if (!raw) {
		return fallback;
	}
	try {
		const parsed = new URL(raw);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			return parsed.origin;
		}
	} catch {
		// Fall back to default LAN Nuvio Web URL.
	}
	return fallback;
}

function handleLanding(ctx: RequestContext, error?: string): void {
	const companionUrl = proxyBaseFromRequest(ctx.req);
	const webUrl = defaultWebUrl(ctx.req, ctx.webPort);
	writeHtml(
		ctx.res,
		error ? 401 : 200,
		renderLandingPage({
			os: ctx.os,
			ffmpeg: ctx.hasFfmpeg,
			ffprobe: ctx.hasFfprobe,
			activeJobs: ctx.registry.activeCount,
			version: COMPANION_VERSION,
			companionUrl,
			webUrl,
			error,
		}),
		ctx.cors,
	);
}

function handlePair(ctx: RequestContext): void {
	const provided = extractToken(ctx.req.headers, ctx.url);
	if (!verifyToken(provided, ctx.token) && !ctx.pairing?.accept(provided)) {
		handleLanding(
			ctx,
			"Invalid or missing pairing token. Copy the exact token or Pair Link from your terminal.",
		);
		return;
	}
	const companionUrl = proxyBaseFromRequest(ctx.req);
	const webOrigin = ctx.pairing
		? defaultWebUrl(ctx.req, ctx.webPort)
		: resolvePairWebOrigin(
				ctx.url.searchParams.get("web"),
				defaultWebUrl(ctx.req, ctx.webPort),
			);
	const redirectUrl = new URL(`${webOrigin}/settings/server`);
	redirectUrl.searchParams.set("companion", companionUrl);
	redirectUrl.hash = new URLSearchParams({ token: ctx.token }).toString();
	redirectUrl.searchParams.set("autoconnect", "1");
	ctx.res.writeHead(302, {
		...ctx.cors,
		location: redirectUrl.toString(),
		"cache-control": "no-store",
	});
	ctx.res.end();
}

async function routeRequest(ctx: RequestContext): Promise<void> {
	if (ctx.req.method === "OPTIONS") {
		ctx.res.writeHead(204, ctx.cors);
		ctx.res.end();
		return;
	}
	const path = ctx.url.pathname;
	if (path === "/favicon.ico") {
		ctx.res.writeHead(204, ctx.cors);
		ctx.res.end();
		return;
	}
	if (path === "/" && ctx.req.method === "GET") {
		handleLanding(ctx);
		return;
	}
	if (path === "/pair" && ctx.req.method === "POST") {
		const body = await readJsonBody(ctx.req);
		if (typeof body.code === "string" && ctx.pairing?.accept(body.code)) {
			writeJson(ctx.res, 200, { token: ctx.token }, ctx.cors);
		} else {
			writeJson(
				ctx.res,
				401,
				{ ok: false, error: "Invalid or expired pairing code" },
				ctx.cors,
			);
		}
		return;
	}
	if (path === "/pair" && ctx.req.method === "GET") {
		handlePair(ctx);
		return;
	}
	if (path === "/health" && ctx.req.method === "GET") {
		if (ctx.req.headers["x-nuvio-token"] && !requireAuth(ctx)) return;
		handleHealth(ctx);
		return;
	}
	if (!requireAuth(ctx)) {
		return;
	}
	if (path === "/shutdown" && ctx.req.method === "POST") {
		const killedJobs = ctx.registry.killAll();
		writeJson(ctx.res, 200, { ok: true, stopping: true, killedJobs }, ctx.cors);
		ctx.res.once("finish", () => {
			setImmediate(() => {
				void ctx.shutdown();
			});
		});
		return;
	}
	if (
		path === "/proxy" &&
		(ctx.req.method === "GET" || ctx.req.method === "HEAD")
	) {
		await handleProxy(ctx);
		return;
	}
	if (path === "/probe" && ctx.req.method === "POST") {
		await handleProbe(ctx);
		return;
	}
	if (path === "/remux" && ctx.req.method === "GET") {
		await handleRemux(ctx);
		return;
	}
	const hlsMatch = path.match(/^\/hls\/([a-zA-Z0-9_-]{1,64})\/([^/]+)$/);
	if (hlsMatch?.[2] === "close" && ctx.req.method === "POST") {
		ctx.hlsManager.remove(hlsMatch[1]);
		ctx.res.writeHead(204, ctx.cors);
		ctx.res.end();
		return;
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
		return;
	}
	if (path === "/subtitle" && ctx.req.method === "GET") {
		await handleSubtitle(ctx);
		return;
	}
	writeJson(ctx.res, 404, { ok: false, error: "Not found" }, ctx.cors);
}

/** Creates and starts the on-demand Nuvio Companion HTTP server. */
export async function createCompanionServer(
	options: CompanionOptions = {},
): Promise<CompanionServerHandle> {
	const host = options.host ?? "0.0.0.0";
	const port = options.port ?? DEFAULT_PORT;
	const webPort =
		options.webPort ?? Number(process.env.NUVIO_WEB_PORT || "5174");
	const token = options.token ?? randomBytes(16).toString("hex");
	const os = detectOs();
	const hasFfmpeg = checkBinary("ffmpeg");
	const hasFfprobe = checkBinary("ffprobe");
	const registry = new ProcessRegistry();
	const probeCache = new ProbeCache();
	const hlsManager = new HlsSessionManager(registry);
	registry.startReaper();
	hlsManager.startReaper();

	let closing: Promise<number> | null = null;
	const server = http.createServer((req, res) => {
		const url = new URL(
			req.url ?? "/",
			`http://${req.headers.host ?? "127.0.0.1"}`,
		);
		const ctx: RequestContext = {
			pairing: options.pairing,
			req,
			res,
			url,
			cors: corsHeaders(req.headers.origin),
			token,
			os,
			registry,
			probeCache,
			hlsManager,
			webPort,
			allowLoopback: options.allowLoopback === true,
			skipDns: options.skipDns === true,
			hasFfmpeg,
			hasFfprobe,
			shutdown,
		};
		void routeRequest(ctx).catch(() => {
			if (!res.headersSent) {
				writeJson(res, 500, { ok: false, error: "Internal error" }, ctx.cors);
			} else {
				res.destroy();
			}
		});
	});

	function shutdown(): Promise<number> {
		if (closing) {
			return closing;
		}
		closing = (async () => {
			registry.stopReaper();
			hlsManager.cleanupAll();
			const killed = registry.killAll();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
			});
			options.onShutdown?.();
			return killed;
		})();
		return closing;
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.removeListener("error", reject);
			resolve();
		});
	});

	const addr = server.address();
	const boundPort = typeof addr === "object" && addr ? addr.port : port;
	return { server, port: boundPort, token, registry, shutdown };
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (!entry) {
		return false;
	}
	return (
		import.meta.url.endsWith(entry.replace(/\\/g, "/")) ||
		entry.endsWith("companion/server.ts") ||
		entry.endsWith("companion\\server.ts")
	);
}

async function startCli(): Promise<void> {
	const portArg = process.env.NUVIO_COMPANION_PORT ?? process.argv[2];
	const parsedPort = portArg ? Number(portArg) : DEFAULT_PORT;
	const port =
		Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
			? parsedPort
			: DEFAULT_PORT;
	const token =
		process.env.NUVIO_COMPANION_TOKEN ||
		(process.env.NUVIO_COMPANION_EPHEMERAL === "1"
			? undefined
			: savedPairingToken());
	const pairing = pairingWindow();
	const allowLoopback = process.env.NUVIO_COMPANION_ALLOW_LOOPBACK === "1";

	const handle = await createCompanionServer({
		pairing,
		port,
		host: "0.0.0.0",
		token,
		allowLoopback,
		onShutdown: () => {
			process.stdout.write(
				"\nNuvio Companion Server stopped cleanly (0 active jobs).\n",
			);
			process.exit(0);
		},
	});

	const lanIp = detectLanIpv4();
	const os = detectOs();
	const hasFfmpeg = checkBinary("ffmpeg");
	const hasFfprobe = checkBinary("ffprobe");
	const localPairUrl = `http://localhost:${handle.port}/pair?token=${pairing.code}`;
	const lanPairUrl = lanIp
		? `http://${lanIp}:${handle.port}/pair?token=${pairing.code}`
		: null;

	process.stdout.write(
		[
			"",
			"==========================================================",
			"  Nuvio Companion Server (On-Demand — No Daemons)",
			"==========================================================",
			`  OS:            ${os}`,
			`  FFmpeg:        ${hasFfmpeg ? "OK" : "MISSING (install ffmpeg)"}`,
			`  FFprobe:       ${hasFfprobe ? "OK" : "MISSING (install ffmpeg)"}`,
			`  Local URL:     http://127.0.0.1:${handle.port}`,
			lanIp
				? `  LAN URL:       http://${lanIp}:${handle.port}`
				: "  LAN URL:       (no LAN IPv4 detected)",
			`  Pairing code:  ${pairing.code} (valid for 10 minutes)`,
			"",
			"  1-TAP AUTO-CONNECT (just open the link — no typing!):",
			`  Mac:           ${localPairUrl}`,
			...(lanPairUrl ? [`  Phone / iPad:  ${lanPairUrl}`] : []),
			"",
			"  Press Ctrl + C (or click Kill & Stop Server in UI)",
			"  to stop immediately with 0% CPU/RAM left running.",
			"==========================================================",
			"",
		].join("\n"),
	);

	const onSignal = () => {
		void handle.shutdown();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	if (process.platform === "win32") {
		process.on("SIGBREAK", onSignal);
	}
}

if (isMainModule()) {
	void startCli();
}

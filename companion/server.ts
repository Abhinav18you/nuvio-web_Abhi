import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import process from "node:process";
import { Readable } from "node:stream";
import { isHlsManifest, rewriteM3u8 } from "./hls-rewrite.ts";
import { HlsSessionManager } from "./hls-session.ts";
import { readJsonBody, writeJson } from "./http.ts";
import { renderLandingPage } from "./landing.ts";
import { checkBinary, detectOs, ProbeCache } from "./media.ts";
import {
	handleProbe,
	handleRemux,
	handleSubtitle,
	routeHls,
} from "./media-handlers.ts";
import { pairingWindow, savedPairingToken } from "./pairing.ts";
import { ProcessRegistry } from "./process-registry.ts";
import {
	corsHeaders,
	extractToken,
	parseHeadersParam,
	validateMediaUrl,
	verifyToken,
} from "./security.ts";
import type { CompanionOs, HealthResponse } from "./types.ts";

export const COMPANION_VERSION = "1.2.1";
const DEFAULT_PORT = 11_470;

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
	const currentHeaders = { ...headers };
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
			Reflect.deleteProperty(currentHeaders, "authorization");
			Reflect.deleteProperty(currentHeaders, "cookie");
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
		await sendProxyResponse(ctx, response, finalUrl);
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

export interface RequestContext {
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
	if (!(verifyToken(provided, ctx.token) || ctx.pairing?.accept(provided))) {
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

function issueInvitation(ctx: RequestContext) {
	const host = detectLanIpv4();
	if (
		!(
			ctx.pairing &&
			host &&
			/^(?:192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
		)
	) {
		writeJson(ctx.res, 503, { ok: false }, ctx.cors);
		return;
	}
	const url = new URL(`http://${host}:${ctx.webPort}/pair-device`);
	url.hash = new URLSearchParams({
		code: ctx.pairing.invite(),
		port: String(ctx.req.socket.localPort),
	}).toString();
	writeJson(ctx.res, 200, { link: url.href }, ctx.cors);
}
async function routeRequest(ctx: RequestContext): Promise<void> {
	const path = ctx.url.pathname;
	if (await publicRoute(ctx, path)) {
		return;
	}
	if (!requireAuth(ctx)) {
		return;
	}
	if (path === "/pair-link" && ctx.req.method === "POST") {
		issueInvitation(ctx);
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
	await routeMedia(ctx, path);
}
async function routeMedia(ctx: RequestContext, path: string) {
	if (path === "/probe" && ctx.req.method === "POST") {
		await handleProbe(ctx);
		return;
	}
	if (path === "/remux" && ctx.req.method === "GET") {
		await handleRemux(ctx);
		return;
	}
	if (await routeHls(ctx, path)) {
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
		if (closing !== null) {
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
			await registry.drain();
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
		Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65_535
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

async function sendProxyResponse(
	ctx: RequestContext,
	response: Response,
	finalUrl: string,
) {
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
}

async function publicRoute(ctx: RequestContext, path: string) {
	if (ctx.req.method === "OPTIONS") {
		ctx.res.writeHead(204, ctx.cors);
		ctx.res.end();
		return true;
	}

	if (path === "/favicon.ico") {
		ctx.res.writeHead(204, ctx.cors);
		ctx.res.end();
		return true;
	}
	if (path === "/" && ctx.req.method === "GET") {
		handleLanding(ctx);
		return true;
	}
	if (path === "/pair" && ctx.req.method === "POST") {
		await exchangeCode(ctx);
		return true;
	}
	if (path === "/pair" && ctx.req.method === "GET") {
		handlePair(ctx);
		return true;
	}
	if (path === "/health" && ctx.req.method === "GET") {
		if (ctx.req.headers["x-nuvio-token"] && !requireAuth(ctx)) {
			return true;
		}
		handleHealth(ctx);
		return true;
	}
	return false;
}

async function exchangeCode(ctx: RequestContext) {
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
}

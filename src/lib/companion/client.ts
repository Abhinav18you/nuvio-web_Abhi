import type {
	CompanionConfig,
	CompanionHealth,
	CompanionProbe,
	HealthCheckResult,
	ShutdownResult,
} from "./types.ts";

export const DEFAULT_COMPANION_URL = "http://127.0.0.1:11470";
export const DEFAULT_COMPANION_PORT = 11_470;

/** True when a companion URL points at `127.0.0.1` / `localhost` / `[::1]`. */
export function isLoopbackCompanionUrl(raw: string): boolean {
	const normalized = normalizeServerUrl(raw);
	if (!normalized) {
		return false;
	}
	try {
		const host = new URL(normalized).hostname.toLowerCase();
		return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
	} catch {
		return false;
	}
}

/**
 * Picks the smart default companion URL for the browser opening Nuvio Web:
 * - On `localhost` / `127.0.0.1` → `http://127.0.0.1:11470`
 * - On a LAN device (e.g. `http://192.168.29.201:5174`) → `http://192.168.29.201:11470`
 */
export function defaultCompanionUrlForPage(pageUrl: string): string {
	try {
		const parsed = new URL(pageUrl);
		const host = parsed.hostname.toLowerCase();
		if (
			!host ||
			host === "localhost" ||
			host === "127.0.0.1" ||
			host === "[::1]"
		) {
			return DEFAULT_COMPANION_URL;
		}
		if (parsed.protocol === "http:") {
			return `http://${parsed.hostname}:${DEFAULT_COMPANION_PORT}`;
		}
	} catch {
		// Fall back to loopback default.
	}
	return DEFAULT_COMPANION_URL;
}

/** Parses a pasted `/pair?token=...` magic link into `{ url, token }`, or null. */
export function parsePairUrl(
	raw: string,
): { url: string; token: string } | null {
	const trimmed = raw.trim();
	if (!trimmed) {
		return null;
	}
	try {
		const parsed = new URL(trimmed);
		const token = (
			new URLSearchParams(parsed.hash.slice(1)).get("token") ??
			parsed.searchParams.get("token")
		)?.trim();
		if (
			(parsed.protocol === "http:" || parsed.protocol === "https:") &&
			token
		) {
			const companionParam = parsed.searchParams.get("companion");
			const baseUrl = companionParam
				? normalizeServerUrl(companionParam)
				: parsed.origin;
			if (baseUrl) {
				return { url: baseUrl, token };
			}
		}
	} catch {
		return null;
	}
	return null;
}

/** Builds a 1-tap Nuvio Web auto-connect magic link for another device. */
export function buildPairLink(
	webOrigin: string,
	companionUrl: string,
	token: string,
): string | null {
	const base = normalizeServerUrl(companionUrl);
	const cleanToken = token.trim();
	if (!(base && cleanToken)) {
		return null;
	}
	try {
		const url = new URL("/settings/server", webOrigin);
		url.searchParams.set("companion", base);
		url.hash = new URLSearchParams({ token: cleanToken }).toString();
		url.searchParams.set("autoconnect", "1");
		return url.toString();
	} catch {
		return null;
	}
}

/** Validates and normalizes an http(s) companion server URL (no trailing slash). */
export function normalizeServerUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) {
		return null;
	}
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		if (!parsed.hostname) {
			return null;
		}
		return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
	} catch {
		return null;
	}
}

/** True when an HTTPS page tries to reach a plain HTTP companion (mixed content). */
export function isMixedContentCompanion(
	serverUrl: string,
	pageProtocol: string,
): boolean {
	const normalized = normalizeServerUrl(serverUrl);
	if (!normalized) {
		return false;
	}
	return (
		pageProtocol === "https:" &&
		normalized.startsWith("http://") &&
		!normalized.startsWith("http://127.0.0.1") &&
		!normalized.startsWith("http://localhost")
	);
}

/** Checks `/health` and measures round-trip latency in ms. */
export async function checkCompanionHealth(
	serverUrl: string,
	fetchImpl: typeof fetch = fetch,
	timeoutMs = 5000,
	token = "",
): Promise<HealthCheckResult> {
	const base = normalizeServerUrl(serverUrl);
	if (!base) {
		return { ok: false, error: "Invalid server URL", latencyMs: 0 };
	}
	const started = Date.now();
	try {
		const res = await fetchImpl(`${base}/health`, {
			signal: AbortSignal.timeout(timeoutMs),
			headers: token.trim() ? { "x-nuvio-token": token.trim() } : {},
			cache: "no-store",
		});
		const latencyMs = Math.max(0, Date.now() - started);
		if (!res.ok) {
			return {
				ok: false,
				error:
					res.status === 401
						? "HTTP 401 · Pair this device again"
						: `HTTP ${res.status}`,
				latencyMs,
			};
		}
		const body = (await res.json()) as Partial<CompanionHealth>;
		if (body.ok !== true || !body.os) {
			return { ok: false, error: "Unexpected response", latencyMs };
		}
		return {
			ok: true,
			latencyMs,
			health: {
				ok: true,
				os: body.os,
				ffmpeg: Boolean(body.ffmpeg),
				ffprobe: Boolean(body.ffprobe),
				activeJobs: Number(body.activeJobs ?? 0),
				version: String(body.version ?? "unknown"),
			},
		};
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : "Connection failed",
			latencyMs: Math.max(0, Date.now() - started),
		};
	}
}

/** Calls `POST /probe` for authoritative audio/subtitle/codec metadata. */
export async function probeWithCompanion(
	config: Pick<CompanionConfig, "url" | "token">,
	mediaUrl: string,
	headers?: Record<string, string>,
	{
		fetchImpl = fetch,
		deep = false,
	}: { fetchImpl?: typeof fetch; deep?: boolean } = {},
): Promise<CompanionProbe | null> {
	const base = normalizeServerUrl(config.url);
	if (!(base && config.token.trim() && mediaUrl)) {
		return null;
	}
	try {
		const res = await fetchImpl(`${base}/probe`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-nuvio-token": config.token.trim(),
			},
			body: JSON.stringify({
				url: mediaUrl,
				headers: headers ?? {},
				deep: deep || undefined,
			}),
			signal: AbortSignal.timeout(deep ? 25_000 : 10_000),
		});
		if (!res.ok) {
			return null;
		}
		const body = (await res.json()) as Partial<CompanionProbe>;
		if (body.ok !== true) {
			return null;
		}
		return {
			ok: true,
			videoCodec: body.videoCodec ?? null,
			videoWidth: body.videoWidth ?? null,
			videoHeight: body.videoHeight ?? null,
			duration: body.duration ?? null,
			formatName: body.formatName ?? null,
			audioTracks: Array.isArray(body.audioTracks) ? body.audioTracks : [],
			subtitleTracks: Array.isArray(body.subtitleTracks)
				? body.subtitleTracks
				: [],
		};
	} catch {
		return null;
	}
}

/** Calls token-protected `POST /shutdown` to kill all FFmpeg jobs and exit. */
export async function shutdownCompanion(
	config: Pick<CompanionConfig, "url" | "token">,
	fetchImpl: typeof fetch = fetch,
): Promise<ShutdownResult> {
	const base = normalizeServerUrl(config.url);
	if (!base) {
		return { ok: false, error: "Invalid server URL" };
	}
	if (!config.token.trim()) {
		return { ok: false, error: "Pairing token is required" };
	}
	try {
		const res = await fetchImpl(`${base}/shutdown`, {
			method: "POST",
			headers: { "x-nuvio-token": config.token.trim() },
			signal: AbortSignal.timeout(5000),
		});
		if (res.status === 401) {
			return { ok: false, error: "Invalid pairing token" };
		}
		if (!res.ok) {
			return { ok: false, error: `HTTP ${res.status}` };
		}
		const body = (await res.json()) as { ok?: boolean; killedJobs?: number };
		return { ok: true, killedJobs: Number(body.killedJobs ?? 0) };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : "Could not reach server",
		};
	}
}

function appendCommonParams(
	url: URL,
	config: Pick<CompanionConfig, "token">,
	mediaUrl: string,
	headers?: Record<string, string>,
): void {
	url.searchParams.set("url", mediaUrl);
	url.searchParams.set("token", config.token.trim());
	if (headers && Object.keys(headers).length > 0) {
		url.searchParams.set("headers", JSON.stringify(headers));
	}
}

export function buildCompanionProxyUrl(
	config: Pick<CompanionConfig, "url" | "token">,
	mediaUrl: string,
	headers?: Record<string, string>,
): string | null {
	const base = normalizeServerUrl(config.url);
	if (!(base && config.token.trim())) {
		return null;
	}
	const url = new URL(`${base}/proxy`);
	appendCommonParams(url, config, mediaUrl, headers);
	return url.toString();
}

export interface CompanionRemuxOptions {
	mediaUrl: string;
	headers?: Record<string, string>;
	audioIndex: number;
	start: number;
	sessionId: string;
	videoCodec?: string | null;
	allowHevcCopy?: boolean;
	forceVideoTranscode?: boolean;
	multiAudio?: boolean;
}

export function buildCompanionRemuxUrl(
	config: Pick<CompanionConfig, "url" | "token">,
	options: CompanionRemuxOptions,
): string | null {
	const base = normalizeServerUrl(config.url);
	if (!(base && config.token.trim())) {
		return null;
	}
	const url = new URL(`${base}/remux`);
	appendCommonParams(url, config, options.mediaUrl, options.headers);
	url.searchParams.set(
		"audio",
		String(Math.max(0, Math.floor(options.audioIndex))),
	);
	if (options.start > 0 && Number.isFinite(options.start)) {
		url.searchParams.set("start", options.start.toFixed(2));
	}
	url.searchParams.set("session", options.sessionId);
	if (options.videoCodec) {
		url.searchParams.set("vcodec", options.videoCodec);
	}
	if (options.allowHevcCopy) {
		url.searchParams.set("hevc", "1");
	}
	if (options.forceVideoTranscode) {
		url.searchParams.set("vtranscode", "1");
	}
	return url.toString();
}

export function buildCompanionHlsUrl(
	config: Pick<CompanionConfig, "url" | "token">,
	options: CompanionRemuxOptions,
): string | null {
	const base = normalizeServerUrl(config.url);
	if (!(base && config.token.trim())) {
		return null;
	}
	const safeSession = options.sessionId.replace(/[^a-zA-Z0-9_-]/g, "") || "s1";
	const url = new URL(`${base}/hls/${safeSession}/index.m3u8`);
	if (options.allowHevcCopy) {
		url.searchParams.set("hevc", "1");
	}
	if (options.multiAudio) {
		url.searchParams.set("multi", "1");
	}
	appendCommonParams(url, config, options.mediaUrl, options.headers);
	url.searchParams.set(
		"audio",
		String(Math.max(0, Math.floor(options.audioIndex))),
	);
	if (options.start > 0 && Number.isFinite(options.start)) {
		url.searchParams.set("start", options.start.toFixed(2));
	}
	if (options.videoCodec) {
		url.searchParams.set("vcodec", options.videoCodec);
	}
	if (options.forceVideoTranscode) {
		url.searchParams.set("vtranscode", "1");
	}
	return url.toString();
}

export function buildCompanionSubtitleUrl(
	config: Pick<CompanionConfig, "url" | "token">,
	mediaUrl: string,
	index: number,
	headers?: Record<string, string>,
): string | null {
	const base = normalizeServerUrl(config.url);
	if (!(base && config.token.trim())) {
		return null;
	}
	const url = new URL(`${base}/subtitle`);
	appendCommonParams(url, config, mediaUrl, headers);
	url.searchParams.set("index", String(Math.max(0, Math.floor(index))));
	return url.toString();
}

export async function requestPairLink(
	config: CompanionConfig,
): Promise<string> {
	const base = normalizeServerUrl(config.url);
	if (!(base && config.token)) {
		throw new Error("Pairing unavailable");
	}
	const response = await fetch(`${base}/pair-link`, {
		method: "POST",
		headers: { "x-nuvio-token": config.token },
		signal: AbortSignal.timeout(5000),
	});
	if (!response.ok) {
		throw new Error("Pairing unavailable");
	}
	const { link } = await response.json();
	const target = new URL(link);
	if (target.pathname !== "/pair-device" || isLoopbackCompanionUrl(link)) {
		throw new Error("Invalid pairing address");
	}
	return target.href;
}

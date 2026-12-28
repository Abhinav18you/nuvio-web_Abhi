import { createHash, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Headers forwarded upstream when requested via Stremio `proxyHeaders`. */
const ALLOWED_FORWARD_HEADERS = new Set([
	"referer",
	"user-agent",
	"origin",
	"cookie",
	"accept",
	"accept-language",
	"authorization",
]);

function sha256(value: string): Buffer {
	return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time pairing token comparison (hashes normalize input length). */
export function verifyToken(
	provided: string | null | undefined,
	expected: string,
): boolean {
	if (!(provided && expected)) {
		return false;
	}
	return timingSafeEqual(sha256(provided), sha256(expected));
}

/** Reads pairing token from `x-nuvio-token`, `Authorization: Bearer`, or `?token=`. */
export function extractToken(
	headers: Record<string, string | string[] | undefined>,
	url: URL,
): string | null {
	const headerToken = headers["x-nuvio-token"];
	if (typeof headerToken === "string" && headerToken.trim()) {
		return headerToken.trim();
	}
	const authHeader = headers.authorization;
	if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
		const bearer = authHeader.slice(7).trim();
		if (bearer) {
			return bearer;
		}
	}
	const queryToken = url.searchParams.get("token");
	return queryToken?.trim() || null;
}

/** Sanitizes user/addon-supplied request headers, rejecting CRLF injection. */
export function sanitizeForwardHeaders(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {};
	}
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value !== "string") {
			continue;
		}
		const lower = key.trim().toLowerCase();
		if (!ALLOWED_FORWARD_HEADERS.has(lower)) {
			continue;
		}
		if (/[\r\n\0]/.test(value)) {
			continue;
		}
		out[lower] = value.trim();
	}
	return out;
}

/** Parses optional JSON-encoded `headers` query param cleanly. */
export function parseHeadersParam(raw: string | null): Record<string, string> {
	if (!raw) {
		return {};
	}
	try {
		return sanitizeForwardHeaders(JSON.parse(raw));
	} catch {
		return {};
	}
}

/** Formats sanitized headers as FFmpeg `-headers` argument (CRLF-delimited). */
export function formatFfmpegHeaders(headers: Record<string, string>): string {
	const lines: string[] = [];
	for (const [key, value] of Object.entries(headers)) {
		if (!(/[\r\n\0]/.test(key) || /[\r\n\0]/.test(value))) {
			lines.push(`${key}: ${value}`);
		}
	}
	return lines.length > 0 ? `${lines.join("\r\n")}\r\n` : "";
}

function ipv4ToInt(ip: string): number {
	return (
		ip
			.split(".")
			.reduce((accumulator, part) => accumulator * 256 + Number(part), 0) >>> 0
	);
}

function inCidr(value: number, base: string, bits: number): boolean {
	const mask = bits === 0 ? 0 : (0xff_ff_ff_ff << (32 - bits)) >>> 0;
	return (value & mask) >>> 0 === (ipv4ToInt(base) & mask) >>> 0;
}

function isBlockedIpv4(ip: string, allowLoopback: boolean): boolean {
	const value = ipv4ToInt(ip);
	if (!allowLoopback && inCidr(value, "127.0.0.0", 8)) {
		return true;
	}
	return (
		inCidr(value, "0.0.0.0", 8) ||
		inCidr(value, "169.254.0.0", 16) ||
		inCidr(value, "224.0.0.0", 4) ||
		inCidr(value, "240.0.0.0", 4)
	);
}

function isBlockedIpv6(ip: string, allowLoopback: boolean): boolean {
	const normalized = ip.toLowerCase().replace(/^\[|\]$/g, "");
	if (normalized === "::" || normalized === "0:0:0:0:0:0:0:0") {
		return true;
	}
	if (
		!allowLoopback &&
		(normalized === "::1" || normalized === "0:0:0:0:0:0:0:1")
	) {
		return true;
	}
	const mappedMatch = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (mappedMatch) {
		return isBlockedIpv4(mappedMatch[1], allowLoopback);
	}
	if (/^fe[89ab]/.test(normalized) || normalized.startsWith("ff")) {
		return true;
	}
	return false;
}

export function isBlockedIp(ip: string, allowLoopback = false): boolean {
	const family = isIP(ip.replace(/^\[|\]$/g, ""));
	if (family === 4) {
		return isBlockedIpv4(ip, allowLoopback);
	}
	if (family === 6) {
		return isBlockedIpv6(ip, allowLoopback);
	}
	return true;
}

export interface UrlValidationOptions {
	allowLoopback?: boolean;
	skipDns?: boolean;
}

/** Validates an upstream media URL against non-HTTP schemes and SSRF targets. */
export async function validateMediaUrl(
	rawUrl: string | null | undefined,
	options: UrlValidationOptions = {},
): Promise<URL> {
	if (!rawUrl || typeof rawUrl !== "string") {
		throw new Error("Missing media URL");
	}
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error("Invalid media URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Only http and https URLs are allowed");
	}
	const host = parsed.hostname.replace(/^\[|\]$/g, "");
	if (!host) {
		throw new Error("Invalid media host");
	}
	const allowLoopback = options.allowLoopback === true;
	const family = isIP(host);
	if (family) {
		if (isBlockedIp(host, allowLoopback)) {
			throw new Error("Target IP address is blocked");
		}
		return parsed;
	}
	if (
		!allowLoopback &&
		(host.toLowerCase() === "localhost" ||
			host.toLowerCase().endsWith(".localhost"))
	) {
		throw new Error("Loopback host is blocked");
	}
	await validateDns(host, allowLoopback, options);
	return parsed;
}

/** CORS headers allowing Nuvio Web (desktop/iPad/tunnel) to call the companion. */
export function corsHeaders(
	origin?: string | string[],
): Record<string, string> {
	const value =
		typeof origin === "string" && origin.trim() ? origin.trim() : "*";
	return {
		"access-control-allow-origin": value,
		"access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
		"access-control-allow-headers":
			"Content-Type, Range, Authorization, x-nuvio-token",
		"access-control-expose-headers":
			"Content-Length, Content-Range, Accept-Ranges, Content-Type, X-Nuvio-Remux-Mode",
		"access-control-max-age": "86400",
		vary: "Origin",
	};
}

async function validateDns(
	host: string,
	allowLoopback: boolean,
	options: UrlValidationOptions,
) {
	if (!options.skipDns) {
		const answers = await lookup(host, { all: true }).catch(() => {
			throw new Error("Could not resolve media host");
		});
		if (answers.length === 0) {
			throw new Error("Media host did not resolve");
		}
		for (const answer of answers) {
			if (isBlockedIp(answer.address, allowLoopback)) {
				throw new Error("Media host resolved to a blocked address");
			}
		}
	}
}

import type { ErrorData } from "hls.js";

/** A different id per mount, including duplicated tabs on insecure LAN origins
 * where crypto.randomUUID is unavailable. */
export function playbackSessionId(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
		n.toString(16).padStart(2, "0"),
	).join("");
}

export function companionSession(src: string): URL | null {
	try {
		const url = new URL(src);
		return /\/hls\/[\w-]+\/index\.m3u8$/i.test(url.pathname) &&
			url.searchParams.has("token") &&
			url.searchParams.has("url")
			? url
			: null;
	} catch {
		return null;
	}
}

/** An EVENT playlist grows as FFmpeg writes segments. Its current end is never
 * a reliable movie duration, even when the media element reports a finite value. */
export function movieDuration(
	...values: (number | null | undefined)[]
): number | null {
	return (
		values.find(
			(value): value is number =>
				typeof value === "number" && Number.isFinite(value) && value > 0,
		) ?? null
	);
}

export function releaseSession(url: URL): void {
	const close = new URL("close", url);
	void fetch(close, {
		method: "POST",
		headers: { "x-nuvio-token": url.searchParams.get("token") ?? "" },
		keepalive: true,
	}).catch(() => undefined); // The idle reaper handles disconnects.
}

function cleanDetail(raw: string): string {
	return raw
		.replace(/(?:https?|blob|file)(?::|%3a)\S+/gi, "[source]")
		.replace(/\S*[?&]\S+=\S*/g, "[redacted]")
		.replace(
			/(?:authorization|bearer|cookie|token[=:]|api[-_]?key|password).*/gi,
			"[redacted]",
		)
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 360);
}

function responseError(raw: unknown): string {
	try {
		const value =
			raw instanceof ArrayBuffer
				? new TextDecoder().decode(raw.slice(0, 4096))
				: raw;
		const body =
			typeof value === "string" ? JSON.parse(value.slice(0, 4096)) : value;
		if (
			body &&
			typeof body === "object" &&
			"error" in body &&
			typeof body.error === "string"
		) {
			return cleanDetail(body.error);
		}
	} catch {
		// Never show raw HTML, response blobs or signed URLs.
	}
	return "";
}

export function describeHlsError(
	data: Pick<
		ErrorData,
		"type" | "details" | "response" | "networkDetails" | "reason"
	> & { error?: Error },
): string {
	const network = data.networkDetails as XMLHttpRequest | undefined;
	const status = data.response?.code || network?.status;
	const detail =
		responseError(network?.response) ||
		responseError(data.response?.data) ||
		cleanDetail(data.reason || data.error?.message || "");
	return [
		"HLS",
		data.type,
		data.details,
		status ? `HTTP ${status}` : "",
		detail,
	]
		.filter(Boolean)
		.join(" · ");
}

export function describeMediaError(error: MediaError | null): string {
	return [
		"HLS",
		["unknown", "aborted", "network", "decode", "unsupported"][
			error?.code ?? 0
		],
		cleanDetail(error?.message || ""),
	]
		.filter(Boolean)
		.join(" · ");
}

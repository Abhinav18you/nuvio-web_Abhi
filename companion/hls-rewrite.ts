/**
 * Rewrites HLS (`.m3u8`) manifests so every segment, variant playlist,
 * `#EXT-X-MEDIA` audio/subtitle rendition, `#EXT-X-KEY` key URI, and
 * `#EXT-X-MAP` init segment flows through the companion `/proxy` endpoint.
 */
export function buildProxyUrl(options: {
	proxyBaseUrl: string;
	targetUrl: string;
	token: string;
	headers: Record<string, string>;
}): string {
	const url = new URL(`${options.proxyBaseUrl.replace(/\/$/, "")}/proxy`);
	url.searchParams.set("url", options.targetUrl);
	url.searchParams.set("token", options.token);
	if (Object.keys(options.headers).length > 0) {
		url.searchParams.set("headers", JSON.stringify(options.headers));
	}
	return url.toString();
}

function resolveUri(uri: string, baseUrl: string): string | null {
	const trimmed = uri.trim();
	if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) {
		return null;
	}
	try {
		const resolved = new URL(trimmed, baseUrl);
		if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
			return null;
		}
		return resolved.toString();
	} catch {
		return null;
	}
}

export function isHlsManifest(
	url: string,
	contentType: string | null,
): boolean {
	const essence = (contentType ?? "").split(";")[0].trim().toLowerCase();
	if (
		essence === "application/vnd.apple.mpegurl" ||
		essence === "application/x-mpegurl" ||
		essence === "audio/mpegurl"
	) {
		return true;
	}
	try {
		return new URL(url).pathname.toLowerCase().endsWith(".m3u8");
	} catch {
		return url.toLowerCase().includes(".m3u8");
	}
}

export function rewriteM3u8(
	manifestText: string,
	options: {
		baseUrl: string;
		proxyBaseUrl: string;
		token: string;
		headers: Record<string, string>;
	},
): string {
	const wrap = (rawUri: string) => {
		const absolute = resolveUri(rawUri, options.baseUrl);
		if (!absolute) {
			return rawUri;
		}
		return buildProxyUrl({
			proxyBaseUrl: options.proxyBaseUrl,
			targetUrl: absolute,
			token: options.token,
			headers: options.headers,
		});
	};

	return manifestText
		.split(/\r?\n/)
		.map((line) => {
			const trimmed = line.trim();
			if (!trimmed) {
				return line;
			}
			if (trimmed.startsWith("#")) {
				return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
					return `URI="${wrap(uri)}"`;
				});
			}
			return wrap(trimmed);
		})
		.join("\n");
}

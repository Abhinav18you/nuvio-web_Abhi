import { httpUrlOrNull } from "#lib/core/url.js";
import { readJsonCapped, safeFetch } from "#lib/server/safe-fetch.js";
import type { PluginManifest, PluginProviderEntry } from "./types.ts";

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 10_000;

function stringOr(value: unknown, fallback = ""): string {
	return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function stringArray(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

function normalizeProvider(raw: unknown): PluginProviderEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return null;
	}
	const entry = raw as Record<string, unknown>;
	const id = stringOr(entry.id);
	const name = stringOr(entry.name, id);
	const filename = stringOr(entry.filename, stringOr(entry.url));
	if (!(id && filename)) {
		return null;
	}
	const types = stringArray(entry.supportedTypes);
	return {
		id,
		name,
		description: stringOr(entry.description),
		version: stringOr(entry.version, "1.0.0"),
		author: stringOr(entry.author),
		supportedTypes: types.length > 0 ? types : ["movie", "tv"],
		filename,
		formats: stringArray(entry.formats),
		contentLanguage: stringArray(entry.contentLanguage),
		enabled: entry.enabled !== false,
	};
}

/**
 * Parses a Nuvio plugin repository manifest (`manifest.json` or `repo.json`).
 * Supports `{ providers: [...] }`, `{ scrapers: [...] }`, `{ plugins: [...] }`,
 * and bare provider arrays.
 */
export function parsePluginManifest(
	raw: unknown,
	repoUrl: string,
): PluginManifest {
	if (Array.isArray(raw)) {
		const providers = raw
			.map(normalizeProvider)
			.filter((item): item is PluginProviderEntry => item !== null);
		if (providers.length === 0) {
			throw new Error("Plugin manifest has no valid providers");
		}
		return {
			name: new URL(repoUrl).hostname,
			description: "",
			version: "1.0.0",
			providers,
		};
	}
	if (!raw || typeof raw !== "object") {
		throw new Error("Plugin manifest must be a JSON object");
	}
	const obj = raw as Record<string, unknown>;
	const rawList = Array.isArray(obj.providers)
		? obj.providers
		: Array.isArray(obj.scrapers)
			? obj.scrapers
			: Array.isArray(obj.plugins)
				? obj.plugins
				: null;
	if (!rawList) {
		throw new Error("Plugin manifest is missing a providers list");
	}
	const seen = new Set<string>();
	const providers: PluginProviderEntry[] = [];
	for (const item of rawList) {
		const normalized = normalizeProvider(item);
		if (normalized && !seen.has(normalized.id)) {
			seen.add(normalized.id);
			providers.push(normalized);
		}
	}
	if (providers.length === 0) {
		throw new Error("Plugin manifest has no valid providers");
	}
	return {
		name: stringOr(obj.name, new URL(repoUrl).hostname),
		description: stringOr(obj.description),
		version: stringOr(obj.version, "1.0.0"),
		providers,
	};
}

/** Resolves a provider's JS filename or URL safely relative to `repoUrl`. */
export function resolveProviderUrl(
	repoUrl: string,
	filename: string,
): string | null {
	try {
		const resolved = new URL(filename, repoUrl);
		return httpUrlOrNull(resolved.toString());
	} catch {
		return null;
	}
}

/** Fetches and validates a Nuvio plugin repo manifest with SSRF protection. */
export async function fetchPluginManifest(
	rawUrl: string,
	fetchImpl: typeof fetch,
): Promise<{ url: string; manifest: PluginManifest }> {
	const normalized = httpUrlOrNull(rawUrl.trim());
	if (!normalized) {
		throw new Error("Plugin repository URL must use http or https");
	}
	const response = await safeFetch(
		normalized,
		fetchImpl,
		{
			headers: { accept: "application/json" },
			signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
		},
		{ allowHttp: true },
	);
	if (!response.ok) {
		throw new Error(`Plugin manifest returned HTTP ${response.status}`);
	}
	const data = await readJsonCapped(response, MAX_MANIFEST_BYTES);
	return {
		url: normalized,
		manifest: parsePluginManifest(data, normalized),
	};
}

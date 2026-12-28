import type { StreamWithSource } from "#lib/addons/client.js";
import type { AddonError } from "#lib/addons/types.js";
import { pooledMap } from "#lib/core/pool.js";
import { readTextCapped, safeFetch } from "#lib/server/safe-fetch.js";
import type { Logger } from "#lib/services/index.js";
import { parseVideoId } from "#lib/watch/playback-context.js";
import { runPluginGetStreams } from "./runtime.ts";
import type { PluginStore } from "./store.ts";

const MAX_PLUGIN_BYTES = 1024 * 1024;
const PLUGIN_CONCURRENCY = 3;

export async function pullPluginStreams(options: {
	store: PluginStore;
	userId: string;
	profileId: number;
	video: { type: string; id: string };
	fetchImpl: typeof fetch;
	logger?: Pick<Logger, "warn">;
}): Promise<{ streams: StreamWithSource[]; errors: AddonError[] }> {
	const providers = options.store.enabledProviders(
		options.userId,
		options.profileId,
		options.video.type,
	);
	if (providers.length === 0) {
		return { streams: [], errors: [] };
	}

	const parsed = parseVideoId(options.video.type, options.video.id);
	const tmdbId = parsed.contentId.startsWith("tmdb:")
		? parsed.contentId.slice(5)
		: parsed.contentId;
	const mediaType: "movie" | "tv" =
		options.video.type === "series" ? "tv" : "movie";
	const errors: AddonError[] = [];

	const batches = await pooledMap(
		providers,
		PLUGIN_CONCURRENCY,
		async (entry) => {
			try {
				const response = await safeFetch(
					entry.providerUrl,
					options.fetchImpl,
					{ signal: AbortSignal.timeout(8000) },
					{ allowHttp: true },
				);
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}
				const code = await readTextCapped(response, MAX_PLUGIN_BYTES);
				const { streams } = await runPluginGetStreams({
					code,
					tmdbId,
					mediaType,
					season: parsed.season ?? null,
					episode: parsed.episode ?? null,
					fetchImpl: options.fetchImpl,
				});
				return streams.map((stream): StreamWithSource => ({
					url: stream.url,
					name: stream.quality
						? `${stream.name} ${stream.quality}`
						: stream.name,
					title: stream.title,
					addonId: `plugin:${entry.provider.id}`,
					addonName: entry.provider.name,
					behaviorHints:
						stream.headers || stream.size
							? {
									proxyHeaders: stream.headers
										? { request: stream.headers }
										: undefined,
									videoSize: stream.size,
								}
							: undefined,
				}));
			} catch (error) {
				options.logger?.warn("Plugin provider failed", {
					provider: entry.provider.id,
					error: String(error),
				});
				errors.push({
					addonUrl: entry.providerUrl,
					addonName: entry.provider.name,
					resource: "stream",
					reason: "unreachable",
				});
				return [] as StreamWithSource[];
			}
		},
	);

	return { streams: batches.flat(), errors };
}

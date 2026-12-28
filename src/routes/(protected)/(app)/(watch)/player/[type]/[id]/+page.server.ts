import { getAddonClient, titleMeta } from "#lib/addons/server.js";
import { pullMediaSegments } from "#lib/player/segments-data.js";
import { pullPluginStreams } from "#lib/plugins/server.js";
import { PLUGIN_STORE } from "#lib/plugins/tokens.js";
import { pinnedFetch } from "#lib/server/safe-fetch.js";
import { LOGGER } from "#lib/services/index.js";
import { profileData } from "#lib/userdata/server.js";
import { parseVideoId } from "#lib/watch/playback-context.js";
import {
	pullPlaybackMeta,
	pullPlaybackResume,
	pullStreams,
	pullSubtitles,
	pullUpcoming,
	shapeStream,
} from "#lib/watch/watch-data.js";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = ({
	params,
	locals,
	fetch,
	parent,
	url,
}) => {
	// Streamed, never awaited: the player shell paints on navigation and these
	// fill in behind it. Meta and resume are separate promises so the resume
	// seek never waits on the slowest meta addon.
	const video = { type: params.type, id: params.id };
	const parsed = parseVideoId(video.type, video.id);
	const context = pullPlaybackMeta(
		video,
		async (type, id) => (await titleMeta(type, id))?.meta ?? null,
	).catch(() => null);
	const client = getAddonClient().then((addons) => addons.client);
	return {
		context,
		resume: pullPlaybackResume(profileData(locals, fetch), video).catch(
			() => null,
		),
		// Its own promise, chained off the context, so a schedule lookup that
		// has to go to TVmaze never holds up the player's heading.
		upcoming: context.then((ctx) => pullUpcoming(ctx)).catch(() => null),
		// A URL that names its stream (a pick from the drawer, a reload) plays
		// it from this browser's storage: no fan-out to the addons for it.
		streams: url.searchParams.has("stream")
			? null
			: Promise.all([
					client.then((addons) => pullStreams(addons, video)).catch(() => []),
					locals.session?.accountKey && locals.profileId != null
						? pullPluginStreams({
								store: locals.services.get(PLUGIN_STORE),
								userId: locals.session.accountKey,
								profileId: locals.profileId,
								video,
								fetchImpl: pinnedFetch,
								logger: locals.services.get(LOGGER),
							})
								.then((res) => res.streams)
								.catch(() => [])
						: Promise.resolve([]),
				]).then(([addonStreams, pluginStreams]) => [
					...addonStreams,
					...pluginStreams.map((stream, index) =>
						shapeStream(stream, addonStreams.length + index),
					),
				]),
		subtitles: client
			.then((addons) =>
				pullSubtitles(addons, {
					type: video.type === "series" ? "series" : "movie",
					id: video.id,
				}),
			)
			.catch(() => []),
		segments: parent()
			.then(({ ui }) =>
				pullMediaSegments({
					contentId: parsed.contentId,
					season: parsed.season ?? null,
					episode: parsed.episode ?? null,
					apiKey: ui.introDbApiKey,
				}),
			)
			.catch(() => null),
	};
};

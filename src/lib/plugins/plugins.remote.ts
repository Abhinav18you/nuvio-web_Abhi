import { error } from "@sveltejs/kit";
import * as v from "valibot";
import { m } from "#lib/i18n/index.js";
import { requireProfile } from "#lib/server/guards.js";
import { pinnedFetch } from "#lib/server/safe-fetch.js";
import { LOGGER } from "#lib/services/index.js";
import { command, query } from "$app/server";
import { fetchPluginManifest } from "./manifest.ts";
import { PLUGIN_STORE } from "./tokens.ts";

function requirePluginScope() {
	const ctx = requireProfile();
	const userId = ctx.event.locals.session?.accountKey;
	if (!userId) {
		error(401, m.error_no_active_profile());
	}
	return {
		...ctx,
		userId,
		store: ctx.event.locals.services.get(PLUGIN_STORE),
	};
}

export const listPluginRepos = query(() => {
	const { store, userId, profileId } = requirePluginScope();
	return store.list(userId, profileId);
});

export const addPluginRepo = command(
	v.object({ url: v.pipe(v.string(), v.trim(), v.url()) }),
	async ({ url }) => {
		const { event, store, userId, profileId } = requirePluginScope();
		try {
			const fetched = await fetchPluginManifest(url, pinnedFetch);
			const saved = store.upsert(
				userId,
				profileId,
				fetched.url,
				fetched.manifest,
			);
			await listPluginRepos().refresh();
			return { ok: true as const, repo: saved };
		} catch (cause) {
			event.locals.services.get(LOGGER).warn("Plugin repo install failed", {
				error: String(cause),
			});
			return {
				ok: false as const,
				message:
					cause instanceof Error
						? cause.message
						: m.settings_plugins_invalid_manifest(),
			};
		}
	},
);

export const togglePluginRepo = command(
	v.object({ url: v.string(), enabled: v.boolean() }),
	async ({ url, enabled }) => {
		const { store, userId, profileId } = requirePluginScope();
		store.setRepoEnabled(userId, profileId, url, enabled);
		await listPluginRepos().refresh();
		return { ok: true as const };
	},
);

export const togglePluginProvider = command(
	v.object({
		url: v.string(),
		providerId: v.string(),
		enabled: v.boolean(),
	}),
	async ({ url, providerId, enabled }) => {
		const { store, userId, profileId } = requirePluginScope();
		store.setProviderEnabled(userId, profileId, url, providerId, enabled);
		await listPluginRepos().refresh();
		return { ok: true as const };
	},
);

export const refreshPluginRepo = command(
	v.object({ url: v.pipe(v.string(), v.trim(), v.url()) }),
	async ({ url }) => {
		const { store, userId, profileId } = requirePluginScope();
		try {
			const fetched = await fetchPluginManifest(url, pinnedFetch);
			const saved = store.upsert(
				userId,
				profileId,
				fetched.url,
				fetched.manifest,
			);
			await listPluginRepos().refresh();
			return { ok: true as const, repo: saved };
		} catch (cause) {
			return {
				ok: false as const,
				message:
					cause instanceof Error
						? cause.message
						: m.settings_plugins_refresh_failed(),
			};
		}
	},
);

export const removePluginRepo = command(
	v.object({ url: v.string() }),
	async ({ url }) => {
		const { store, userId, profileId } = requirePluginScope();
		store.remove(userId, profileId, url);
		await listPluginRepos().refresh();
		return { ok: true as const };
	},
);

import type { Database } from "bun:sqlite";
import type { DatabaseService } from "#lib/services/database.service.js";
import { resolveProviderUrl } from "./manifest.ts";
import type {
	PluginManifest,
	PluginProviderEntry,
	PluginRepoRecord,
	ResolvedPluginProvider,
} from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS plugin_repos (
	user_id                  TEXT NOT NULL,
	profile_id               INTEGER NOT NULL,
	url                      TEXT NOT NULL,
	name                     TEXT NOT NULL,
	description              TEXT NOT NULL DEFAULT '',
	version                  TEXT NOT NULL DEFAULT '1.0.0',
	enabled                  INTEGER NOT NULL DEFAULT 1,
	providers_json           TEXT NOT NULL,
	disabled_providers_json  TEXT NOT NULL DEFAULT '[]',
	updated_at               INTEGER NOT NULL,
	PRIMARY KEY (user_id, profile_id, url)
);
`;

interface DbRow {
	url: string;
	name: string;
	description: string;
	version: string;
	enabled: number;
	providers_json: string;
	disabled_providers_json: string;
	updated_at: number;
}

function toRecord(row: DbRow): PluginRepoRecord {
	let providers: PluginProviderEntry[] = [];
	let disabledProviders: string[] = [];
	try {
		providers = JSON.parse(row.providers_json) as PluginProviderEntry[];
	} catch {
		providers = [];
	}
	try {
		disabledProviders = JSON.parse(row.disabled_providers_json) as string[];
	} catch {
		disabledProviders = [];
	}
	return {
		url: row.url,
		name: row.name,
		description: row.description,
		version: row.version,
		enabled: row.enabled === 1,
		providers,
		disabledProviders,
		updatedAt: row.updated_at,
	};
}

/** Per-profile SQLite store for Nuvio JS plugin repositories. */
export class PluginStore {
	#migrated: Database | null = null;

	constructor(
		private readonly database: Pick<DatabaseService, "connect">,
		private readonly now: () => number = Date.now,
	) {}

	#db(): Database {
		const db = this.database.connect();
		if (this.#migrated !== db) {
			db.run(SCHEMA);
			this.#migrated = db;
		}
		return db;
	}

	list(userId: string, profileId: number): PluginRepoRecord[] {
		return this.#db()
			.query<DbRow, [string, number]>(
				"SELECT * FROM plugin_repos WHERE user_id = ? AND profile_id = ? ORDER BY name ASC, url ASC",
			)
			.all(userId, profileId)
			.map(toRecord);
	}

	upsert(
		userId: string,
		profileId: number,
		url: string,
		manifest: PluginManifest,
	): PluginRepoRecord {
		const db = this.#db();
		const updatedAt = this.now();
		db.run(
			`INSERT INTO plugin_repos (user_id, profile_id, url, name, description, version, enabled, providers_json, disabled_providers_json, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, 1, ?, '[]', ?)
			ON CONFLICT (user_id, profile_id, url) DO UPDATE SET
				name = excluded.name,
				description = excluded.description,
				version = excluded.version,
				providers_json = excluded.providers_json,
				updated_at = excluded.updated_at`,
			[
				userId,
				profileId,
				url,
				manifest.name,
				manifest.description,
				manifest.version,
				JSON.stringify(manifest.providers),
				updatedAt,
			],
		);
		return this.list(userId, profileId).find((entry) => entry.url === url)!;
	}

	setRepoEnabled(
		userId: string,
		profileId: number,
		url: string,
		enabled: boolean,
	): boolean {
		const info = this.#db().run(
			"UPDATE plugin_repos SET enabled = ?, updated_at = ? WHERE user_id = ? AND profile_id = ? AND url = ?",
			[enabled ? 1 : 0, this.now(), userId, profileId, url],
		);
		return info.changes > 0;
	}

	setProviderEnabled(
		userId: string,
		profileId: number,
		url: string,
		providerId: string,
		enabled: boolean,
	): boolean {
		const repo = this.list(userId, profileId).find((entry) => entry.url === url);
		if (!repo) {
			return false;
		}
		const disabled = new Set(repo.disabledProviders);
		if (enabled) {
			disabled.delete(providerId);
		} else {
			disabled.add(providerId);
		}
		const info = this.#db().run(
			"UPDATE plugin_repos SET disabled_providers_json = ?, updated_at = ? WHERE user_id = ? AND profile_id = ? AND url = ?",
			[JSON.stringify([...disabled]), this.now(), userId, profileId, url],
		);
		return info.changes > 0;
	}

	remove(userId: string, profileId: number, url: string): boolean {
		const info = this.#db().run(
			"DELETE FROM plugin_repos WHERE user_id = ? AND profile_id = ? AND url = ?",
			[userId, profileId, url],
		);
		return info.changes > 0;
	}

	/** All active providers across enabled repos for a given media type. */
	enabledProviders(
		userId: string,
		profileId: number,
		mediaType: string,
	): ResolvedPluginProvider[] {
		const normalized = mediaType === "series" ? "tv" : mediaType;
		const out: ResolvedPluginProvider[] = [];
		for (const repo of this.list(userId, profileId)) {
			if (!repo.enabled) {
				continue;
			}
			const disabled = new Set(repo.disabledProviders);
			for (const provider of repo.providers) {
				if (!provider.enabled || disabled.has(provider.id)) {
					continue;
				}
				const matches =
					provider.supportedTypes.length === 0 ||
					provider.supportedTypes.includes(normalized) ||
					provider.supportedTypes.includes(mediaType);
				if (!matches) {
					continue;
				}
				const providerUrl = resolveProviderUrl(repo.url, provider.filename);
				if (!providerUrl) {
					continue;
				}
				out.push({
					repoUrl: repo.url,
					repoName: repo.name,
					providerUrl,
					provider,
				});
			}
		}
		return out;
	}
}

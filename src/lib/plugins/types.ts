export type PluginMediaType = "movie" | "tv" | "series";

export interface PluginProviderEntry {
	id: string;
	name: string;
	description: string;
	version: string;
	author: string;
	supportedTypes: string[];
	filename: string;
	formats: string[];
	contentLanguage: string[];
	enabled: boolean;
}

export interface PluginManifest {
	name: string;
	description: string;
	version: string;
	providers: PluginProviderEntry[];
}

export interface PluginRepoRecord {
	url: string;
	name: string;
	description: string;
	version: string;
	enabled: boolean;
	providers: PluginProviderEntry[];
	disabledProviders: string[];
	updatedAt: number;
}

export interface ResolvedPluginProvider {
	repoUrl: string;
	repoName: string;
	providerUrl: string;
	provider: PluginProviderEntry;
}

export interface PluginStreamResult {
	name: string;
	title: string;
	url: string;
	quality?: string;
	headers?: Record<string, string>;
	size?: number;
}

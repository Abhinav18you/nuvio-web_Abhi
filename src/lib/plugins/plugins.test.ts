import { Database } from "bun:sqlite";
import { describe, expect, it, vi } from "vitest";
import { parsePluginManifest, resolveProviderUrl } from "./manifest.ts";
import { runPluginGetStreams } from "./runtime.ts";
import { PluginStore } from "./store.ts";

describe("plugin manifest parser", () => {
	it("parses Nuvio manifest.json providers and resolves relative filenames", () => {
		const manifest = parsePluginManifest(
			{
				name: "Community Repo",
				version: "2.0.0",
				providers: [
					{
						id: "alpha",
						name: "Alpha Provider",
						filename: "providers/alpha.js",
						supportedTypes: ["movie", "tv"],
						enabled: true,
					},
				],
			},
			"https://repo.example/manifest.json",
		);
		expect(manifest.name).toBe("Community Repo");
		expect(manifest.providers[0]?.id).toBe("alpha");
		expect(
			resolveProviderUrl(
				"https://repo.example/manifest.json",
				manifest.providers[0]!.filename,
			),
		).toBe("https://repo.example/providers/alpha.js");
	});

	it("supports repo.json scrapers and bare provider arrays", () => {
		const fromArray = parsePluginManifest(
			[{ id: "beta", name: "Beta", url: "https://cdn.example/beta.js" }],
			"https://repo.example/repo.json",
		);
		expect(fromArray.providers).toHaveLength(1);
		expect(fromArray.providers[0]?.filename).toBe(
			"https://cdn.example/beta.js",
		);
	});
});

describe("PluginStore (SQLite)", () => {
	function makeStore() {
		const db = new Database(":memory:");
		return new PluginStore({ connect: () => db });
	}

	it("stores repos per profile and toggles repos and individual providers", () => {
		const store = makeStore();
		const manifest = parsePluginManifest(
			{
				name: "Repo One",
				providers: [
					{ id: "p1", name: "P1", filename: "p1.js", supportedTypes: ["movie"] },
					{ id: "p2", name: "P2", filename: "p2.js", supportedTypes: ["tv"] },
				],
			},
			"https://plugins.example/manifest.json",
		);

		store.upsert("user-a", 1, "https://plugins.example/manifest.json", manifest);
		expect(store.list("user-a", 1)).toHaveLength(1);
		expect(store.list("user-a", 2)).toHaveLength(0);
		expect(store.enabledProviders("user-a", 1, "movie")).toHaveLength(1);
		expect(store.enabledProviders("user-a", 1, "series")).toHaveLength(1);

		store.setProviderEnabled(
			"user-a",
			1,
			"https://plugins.example/manifest.json",
			"p1",
			false,
		);
		expect(store.enabledProviders("user-a", 1, "movie")).toHaveLength(0);

		store.setRepoEnabled(
			"user-a",
			1,
			"https://plugins.example/manifest.json",
			false,
		);
		expect(store.enabledProviders("user-a", 1, "series")).toHaveLength(0);

		store.remove("user-a", 1, "https://plugins.example/manifest.json");
		expect(store.list("user-a", 1)).toHaveLength(0);
	});
});

describe("QuickJS sandbox runtime", () => {
	it("runs CommonJS provider getStreams with SSRF-guarded fetch bridge", async () => {
		const fakeFetch = vi.fn(async (url: string) => {
			expect(url).toBe("https://8.8.8.8/api/streams?id=550");
			return Response.json({
				url: "https://media.example/fight-club.m3u8",
				quality: "1080p",
			});
		});

		const result = await runPluginGetStreams({
			tmdbId: "550",
			mediaType: "movie",
			season: null,
			episode: null,
			fetchImpl: fakeFetch as unknown as typeof fetch,
			code: `
				function getStreams(tmdbId, mediaType) {
					return fetch("https://8.8.8.8/api/streams?id=" + tmdbId)
						.then(function(res) { return res.json(); })
						.then(function(data) {
							return [{
								name: "SandboxProvider",
								title: mediaType + " stream",
								url: data.url,
								quality: data.quality,
								headers: { Referer: "https://origin.example" }
							}];
						});
				}
				module.exports = { getStreams: getStreams };
			`,
		});

		expect(result.streams).toEqual([
			{
				name: "SandboxProvider",
				title: "movie stream",
				url: "https://media.example/fight-club.m3u8",
				quality: "1080p",
				headers: { referer: "https://origin.example" },
				size: undefined,
			},
		]);
	});

	it("blocks dangerous fetch targets and terminates runaway scripts", async () => {
		const blockedFetch = vi.fn();
		const blockedResult = await runPluginGetStreams({
			tmdbId: "1",
			mediaType: "movie",
			season: null,
			episode: null,
			fetchImpl: blockedFetch as unknown as typeof fetch,
			code: `
				function getStreams() {
					return fetch("http://169.254.169.254/latest/meta-data/").then(function(res) {
						return res.ok ? [{ name: "bad", title: "bad", url: "https://ok.test/a.mp4" }] : [];
					});
				}
				module.exports = { getStreams: getStreams };
			`,
		});
		expect(blockedResult.streams).toEqual([]);
		expect(blockedFetch).not.toHaveBeenCalled();

		await expect(
			runPluginGetStreams({
				tmdbId: "1",
				mediaType: "movie",
				season: null,
				episode: null,
				timeoutMs: 150,
				fetchImpl: blockedFetch as unknown as typeof fetch,
				code: `
					function getStreams() { while (true) {} }
					module.exports = { getStreams: getStreams };
				`,
			}),
		).rejects.toThrow();
	});
});

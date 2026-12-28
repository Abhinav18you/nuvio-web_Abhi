import { browser } from "$app/env";
import {
	checkCompanionHealth,
	DEFAULT_COMPANION_URL,
	defaultCompanionUrlForPage,
	isLoopbackCompanionUrl,
	normalizeServerUrl,
	parsePairUrl,
	shutdownCompanion,
} from "./client.ts";
import type {
	CompanionConfig,
	CompanionHealth,
	CompanionMode,
	CompanionStatus,
	HealthCheckResult,
	ShutdownResult,
} from "./types.ts";

const STORAGE_KEY = "nuvio:companion-server:v1";

function loadInitial(): CompanionConfig {
	const fallbackUrl = browser
		? defaultCompanionUrlForPage(window.location.href)
		: DEFAULT_COMPANION_URL;
	if (!browser) {
		return { mode: "browser", url: fallbackUrl, token: "" };
	}
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		if (!raw) {
			return { mode: "browser", url: fallbackUrl, token: "" };
		}
		const parsed = JSON.parse(raw) as Partial<CompanionConfig>;
		const storedUrl =
			typeof parsed.url === "string" && parsed.url.trim()
				? parsed.url
				: fallbackUrl;
		const token = typeof parsed.token === "string" ? parsed.token : "";
		// On a LAN device with no token yet, don't trap the user on `127.0.0.1`.
		const url =
			!token &&
			isLoopbackCompanionUrl(storedUrl) &&
			!isLoopbackCompanionUrl(fallbackUrl)
				? fallbackUrl
				: storedUrl;
		return {
			mode: parsed.mode === "companion" ? "companion" : "browser",
			url,
			token,
		};
	} catch {
		return { mode: "browser", url: fallbackUrl, token: "" };
	}
}

function persist(config: CompanionConfig): void {
	if (!browser) {
		return;
	}
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
	} catch {
		// Storage unavailable: keep state in memory for this session.
	}
}

class CompanionStore {
	#mode = $state<CompanionMode>("browser");
	#url = $state<string>(DEFAULT_COMPANION_URL);
	#token = $state<string>("");
	#status = $state<CompanionStatus>("idle");
	#health = $state<CompanionHealth | null>(null);
	#latencyMs = $state<number | null>(null);
	#lastError = $state<string | null>(null);
	#initialized = false;
	#checkId = 0;

	hydrate(): void {
		if (this.#initialized || !browser) {
			return;
		}
		this.#initialized = true;
		window.addEventListener("storage", (event) => {
			if (event.key !== STORAGE_KEY) return;
			const saved = loadInitial();
			this.#mode = saved.mode;
			this.#url = saved.url;
			this.#token = saved.token;
			this.#invalidate();
			if (this.configured) void this.testConnection();
		});
		window.addEventListener("focus", () => {
			if (this.configured && this.#status === "offline")
				void this.testConnection();
		});
		const saved = loadInitial();
		this.#mode = saved.mode;
		this.#url = saved.url;
		this.#token = saved.token;
		if (this.#mode === "companion" && normalizeServerUrl(this.#url)) {
			void this.testConnection();
		}
	}

	get mode(): CompanionMode {
		this.hydrate();
		return this.#mode;
	}

	get url(): string {
		this.hydrate();
		return this.#url;
	}

	get token(): string {
		this.hydrate();
		return this.#token;
	}

	get status(): CompanionStatus {
		this.hydrate();
		return this.#status;
	}

	get health(): CompanionHealth | null {
		this.hydrate();
		return this.#health;
	}

	get latencyMs(): number | null {
		this.hydrate();
		return this.#latencyMs;
	}

	get lastError(): string | null {
		this.hydrate();
		return this.#lastError;
	}

	get config(): CompanionConfig {
		this.hydrate();
		return { mode: this.#mode, url: this.#url, token: this.#token };
	}

	/** True when companion mode is selected with a valid URL and token. */
	get configured(): boolean {
		this.hydrate();
		return (
			this.#mode === "companion" &&
			normalizeServerUrl(this.#url) !== null &&
			this.#token.trim().length > 0
		);
	}

	/** True when companion mode is configured and last health check succeeded. */
	get connected(): boolean {
		return this.configured && this.#status === "online";
	}

	#invalidate(): void {
		this.#checkId++;
		this.#status = "idle";
		this.#lastError = null;
		this.#health = null;
	}

	#save(): void {
		persist({ mode: this.#mode, url: this.#url, token: this.#token });
	}

	setMode(mode: CompanionMode): void {
		this.hydrate();
		this.#invalidate();
		this.#mode = mode;
		this.#save();
		if (mode === "browser") {
			this.#status = "idle";
			this.#lastError = null;
		} else if (normalizeServerUrl(this.#url)) {
			void this.testConnection();
		}
	}

	updateConnection(patch: { url?: string; token?: string }): void {
		this.hydrate();
		this.#invalidate();
		const parsedPair = patch.url ? parsePairUrl(patch.url) : null;
		if (parsedPair) {
			this.#url = parsedPair.url;
			this.#token = parsedPair.token;
		} else {
			if (patch.url !== undefined) {
				this.#url = patch.url.trim();
			}
			if (patch.token !== undefined) {
				this.#token = patch.token.trim();
			}
		}
		this.#save();
	}

	/** Applies `?companion=...&token=...&autoconnect=1` magic-link params. */
	async applyPairParams(
		params: URLSearchParams,
	): Promise<HealthCheckResult | null> {
		this.hydrate();
		const rawCompanion = params.get("companion");
		const rawToken = params.get("token");
		if (!(rawCompanion && rawToken)) {
			return null;
		}
		const normalized = normalizeServerUrl(rawCompanion);
		if (!normalized) {
			return null;
		}
		this.#url = normalized;
		this.#token = rawToken.trim();
		this.#mode = "companion";
		this.#save();
		return await this.testConnection();
	}

	async testConnection(): Promise<HealthCheckResult> {
		this.hydrate();
		this.#status = "checking";
		this.#lastError = null;
		const id = ++this.#checkId;
		const base = normalizeServerUrl(this.#url);
		if (base && /^\d{8}$/.test(this.#token)) {
			try {
				const res = await fetch(base + "/pair", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ code: this.#token }),
					signal: AbortSignal.timeout(5000),
				});
				const body = await res.json();
				if (res.ok && typeof body.token === "string" && id === this.#checkId) {
					this.#token = body.token;
					this.#save();
				}
			} catch {
				/* The authenticated check below reports unreachable servers. */
			}
		}
		const result = await checkCompanionHealth(
			this.#url,
			fetch,
			5000,
			this.#token,
		);
		if (id !== this.#checkId) return result;
		if (result.ok) {
			this.#status = "online";
			this.#health = result.health;
			this.#latencyMs = result.latencyMs;
			this.#lastError = null;
		} else {
			this.#status = "offline";
			this.#health = null;
			this.#latencyMs = result.latencyMs;
			this.#lastError = result.error;
		}
		return result;
	}

	disconnect(): void {
		this.hydrate();
		this.#invalidate();
		this.#mode = "browser";
		this.#status = "idle";
		this.#health = null;
		this.#latencyMs = null;
		this.#lastError = null;
		this.#save();
	}

	async killServer(): Promise<ShutdownResult> {
		this.hydrate();
		const result = await shutdownCompanion({
			url: this.#url,
			token: this.#token,
		});
		if (result.ok) {
			this.#invalidate();
			this.#mode = "browser";
			this.#status = "offline";
			this.#health = null;
			this.#latencyMs = null;
			this.#lastError = null;
			this.#save();
		}
		return result;
	}
}

export const companion = new CompanionStore();

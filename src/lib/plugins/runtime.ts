import {
	getQuickJS,
	type QuickJSContext,
	type QuickJSWASMModule,
	shouldInterruptAfterDeadline,
} from "quickjs-emscripten";
import { safeRequestHeaders } from "#lib/core/request-headers.js";
import { httpUrlOrNull } from "#lib/core/url.js";
import { readTextCapped, safeFetch } from "#lib/server/safe-fetch.js";
import type { PluginStreamResult } from "./types.ts";

const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const MAX_STACK_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_FETCH_CALLS = 12;

export interface PluginCallInput {
	code: string;
	tmdbId: string;
	mediaType: "movie" | "tv";
	season: number | null;
	episode: number | null;
	fetchImpl: typeof fetch;
	timeoutMs?: number;
}

export interface PluginRunOutput {
	streams: PluginStreamResult[];
	logs: string[];
}

const SANDBOX_PRELUDE = `
var module = { exports: {} };
var exports = module.exports;
var global = globalThis;
var console = {
	log: function() { __hostLog(Array.prototype.slice.call(arguments).join(" ")); },
	info: function() { __hostLog(Array.prototype.slice.call(arguments).join(" ")); },
	warn: function() { __hostLog(Array.prototype.slice.call(arguments).join(" ")); },
	error: function() { __hostLog(Array.prototype.slice.call(arguments).join(" ")); }
};
function fetch(url, init) {
	return __hostFetch(String(url), JSON.stringify(init || {})).then(function(raw) {
		var data = JSON.parse(raw);
		var hdrs = data.headers || {};
		return {
			ok: Boolean(data.ok),
			status: Number(data.status || 0),
			statusText: String(data.statusText || ""),
			url: String(data.url || url),
			headers: {
				get: function(name) {
					var key = String(name || "").toLowerCase();
					return Object.prototype.hasOwnProperty.call(hdrs, key) ? hdrs[key] : null;
				}
			},
			text: function() { return Promise.resolve(String(data.body || "")); },
			json: function() { return Promise.resolve(JSON.parse(String(data.body || "null"))); }
		};
	});
}
`;

let modulePromise: Promise<QuickJSWASMModule> | null = null;

function getModule(): Promise<QuickJSWASMModule> {
	modulePromise ??= getQuickJS();
	return modulePromise;
}

function normalizeStreams(raw: unknown): PluginStreamResult[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const out: PluginStreamResult[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") {
			continue;
		}
		const item = entry as Record<string, unknown>;
		const url = httpUrlOrNull(typeof item.url === "string" ? item.url : null);
		if (!url) {
			continue;
		}
		const headers =
			item.headers &&
			typeof item.headers === "object" &&
			!Array.isArray(item.headers)
				? safeRequestHeaders(item.headers as Record<string, string>)
				: undefined;
		out.push({
			name:
				typeof item.name === "string" && item.name.trim()
					? item.name.trim()
					: "Plugin",
			title:
				typeof item.title === "string" && item.title.trim()
					? item.title.trim()
					: url,
			url,
			quality:
				typeof item.quality === "string" && item.quality.trim()
					? item.quality.trim()
					: undefined,
			headers:
				headers && Object.keys(headers).length > 0 ? headers : undefined,
			size:
				typeof item.size === "number" && Number.isFinite(item.size)
					? item.size
					: undefined,
		});
	}
	return out;
}

function parseFetchInit(rawJson: string): RequestInit {
	try {
		const parsed = JSON.parse(rawJson) as Record<string, unknown>;
		const method =
			typeof parsed.method === "string" &&
			["GET", "POST", "HEAD"].includes(parsed.method.toUpperCase())
				? parsed.method.toUpperCase()
				: "GET";
		const headers =
			parsed.headers &&
			typeof parsed.headers === "object" &&
			!Array.isArray(parsed.headers)
				? safeRequestHeaders(parsed.headers as Record<string, string>)
				: undefined;
		const body = typeof parsed.body === "string" ? parsed.body : undefined;
		return { method, headers, body };
	} catch {
		return { method: "GET" };
	}
}

async function performSandboxedFetch(
	url: string,
	initRaw: string,
	fetchImpl: typeof fetch,
	timeoutMs: number,
): Promise<string> {
	const init = parseFetchInit(initRaw);
	try {
		const response = await safeFetch(
			url,
			fetchImpl,
			{
				...init,
				signal: AbortSignal.timeout(Math.min(timeoutMs, 8000)),
			},
			{ allowHttp: true },
		);
		const body = await readTextCapped(response, MAX_FETCH_BYTES);
		const headers: Record<string, string> = {};
		response.headers.forEach((value, key) => {
			headers[key.toLowerCase()] = value;
		});
		return JSON.stringify({
			ok: response.ok,
			status: response.status,
			statusText: response.statusText,
			url: response.url || url,
			headers,
			body,
		});
	} catch (error) {
		return JSON.stringify({
			ok: false,
			status: 0,
			statusText: error instanceof Error ? error.message : "Fetch failed",
			url,
			headers: {},
			body: "",
		});
	}
}

function installHostBridges(
	context: QuickJSContext,
	fetchImpl: typeof fetch,
	logs: string[],
	timeoutMs: number,
	state: { disposed: boolean; pending: Set<Promise<void>> },
): void {
	let fetchCalls = 0;

	const logFn = context.newFunction("__hostLog", (msgHandle) => {
		if (logs.length < 30) {
			logs.push(String(context.dump(msgHandle)).slice(0, 300));
		}
	});
	context.setProp(context.global, "__hostLog", logFn);
	logFn.dispose();

	const fetchFn = context.newFunction("__hostFetch", (urlHandle, initHandle) => {
		fetchCalls += 1;
		const deferred = context.newPromise();
		const url = String(context.dump(urlHandle));
		const initRaw = String(context.dump(initHandle ?? context.undefined));

		if (fetchCalls > MAX_FETCH_CALLS) {
			const limitHandle = context.newString(
				JSON.stringify({
					ok: false,
					status: 429,
					statusText: "Too many plugin fetch calls",
					url: "",
					headers: {},
					body: "",
				}),
			);
			deferred.resolve(limitHandle);
			limitHandle.dispose();
			return deferred.handle;
		}

		const job = performSandboxedFetch(url, initRaw, fetchImpl, timeoutMs)
			.then((payload) => {
				if (state.disposed) {
					return;
				}
				const handle = context.newString(payload);
				deferred.resolve(handle);
				handle.dispose();
			})
			.finally(() => {
				state.pending.delete(job);
			});
		state.pending.add(job);
		return deferred.handle;
	});
	context.setProp(context.global, "__hostFetch", fetchFn);
	fetchFn.dispose();
}

function evalOrThrow(
	context: QuickJSContext,
	code: string,
	filename: string,
) {
	const result = context.evalCode(code, filename);
	if (result.error) {
		const err = context.dump(result.error);
		result.error.dispose();
		throw new Error(`${filename} failed: ${String(err)}`);
	}
	return result.value;
}

/**
 * Runs a single Nuvio JS provider's `getStreams(tmdbId, mediaType, season, episode)`
 * inside an isolated QuickJS WASM sandbox with strict memory, stack, deadline,
 * and SSRF-guarded fetch limits.
 */
export async function runPluginGetStreams(
	input: PluginCallInput,
): Promise<PluginRunOutput> {
	const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const deadline = Date.now() + timeoutMs;
	const quickjs = await getModule();
	const runtime = quickjs.newRuntime();
	runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
	runtime.setMaxStackSize(MAX_STACK_BYTES);
	runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
	const context = runtime.newContext();
	const logs: string[] = [];
	const state = { disposed: false, pending: new Set<Promise<void>>() };

	try {
		installHostBridges(context, input.fetchImpl, logs, timeoutMs, state);
		evalOrThrow(context, SANDBOX_PRELUDE, "prelude.js").dispose();
		evalOrThrow(context, input.code, "provider.js").dispose();

		const invokeScript = `(function () {
			var fn = (typeof module !== "undefined" && module.exports && module.exports.getStreams)
				|| (typeof exports !== "undefined" && exports.getStreams)
				|| (typeof getStreams === "function" ? getStreams : null);
			if (typeof fn !== "function") {
				return Promise.resolve("[]");
			}
			return Promise.resolve(
				fn(${JSON.stringify(input.tmdbId)}, ${JSON.stringify(input.mediaType)}, ${JSON.stringify(input.season)}, ${JSON.stringify(input.episode)})
			).then(function (result) {
				return JSON.stringify(Array.isArray(result) ? result : []);
			});
		})()`;

		const promiseHandle = evalOrThrow(context, invokeScript, "invoke.js");
		const settledPromise = context.resolvePromise(promiseHandle);
		promiseHandle.dispose();
		runtime.executePendingJobs();

		while (state.pending.size > 0 && Date.now() < deadline) {
			// biome-ignore lint/performance/noAwaitInLoops: drains dynamically chained plugin fetch calls until settled or timed out
			await Promise.race([...state.pending]);
			runtime.executePendingJobs();
		}
		runtime.executePendingJobs();

		const settled = await settledPromise;
		if (settled.error) {
			const err = context.dump(settled.error);
			settled.error.dispose();
			throw new Error(`Plugin returned rejection: ${String(err)}`);
		}
		const rawJson = String(context.dump(settled.value));
		settled.value.dispose();
		return {
			streams: normalizeStreams(JSON.parse(rawJson)),
			logs,
		};
	} finally {
		state.disposed = true;
		context.dispose();
		runtime.dispose();
	}
}

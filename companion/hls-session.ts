import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mediaDetail } from "./diagnostics.ts";
import { buildHlsArgs, resolveBinary } from "./media.ts";
import type { ProcessRegistry } from "./process-registry.ts";
import type { RemuxRequestOptions } from "./types.ts";

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SEGMENT_FILE_RE = /^seg_(?:\d_)?\d{5,8}\.ts$/;
const TRACK_RE = /^track_\d\.m3u8$/;
const SESSION_IDLE_MS = 5 * 60 * 1000;
const READY_TIMEOUT_MS = 30_000;
const MAX_SESSIONS = 6;

type StartResult =
	| { ok: true; dir: string }
	| { ok: false; error: string; status: number };

interface Session {
	key: string;
	dir: string;
	jobId?: string;
	lastAccess: number;
	ready?: Promise<StartResult>;
	failure?: string;
	master?: string;
}

export function isValidSessionId(id: string): boolean {
	return SESSION_ID_RE.test(id);
}

export function isValidSegmentFilename(name: string): boolean {
	return SEGMENT_FILE_RE.test(name);
}

function masterPlaylist(options: RemuxRequestOptions): string | undefined {
	const tracks = options.audioTracks;
	if (!tracks || tracks.length < 2) return;
	const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
	for (const [i, track] of tracks.entries()) {
		const lang = /^[a-zA-Z0-9-]{2,16}$/.test(track.language)
			? track.language
			: "und";
		const selected = track.index === options.audioIndex ? "YES" : "NO";
		lines.push(
			`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="${lang} ${i + 1}",LANGUAGE="${lang}",DEFAULT=${selected},AUTOSELECT=YES,URI="track_${i + 1}.m3u8"`,
		);
	}
	lines.push(
		'#EXT-X-STREAM-INF:BANDWIDTH=8000000,AUDIO="audio"',
		"track_0.m3u8",
		"",
	);
	return lines.join("\n");
}

/** Each player owns an unpredictable session id. Concurrent manifest reads
 * share startup, including the hardware-to-software retry. */
export class HlsSessionManager {
	readonly #sessions = new Map<string, Session>();
	readonly #registry: ProcessRegistry;
	#reaper?: ReturnType<typeof setInterval>;
	#closed = false;

	constructor(registry: ProcessRegistry) {
		this.#registry = registry;
	}

	startReaper(): void {
		if (this.#reaper) return;
		this.#reaper = setInterval(() => this.#expire(), 30_000);
		this.#reaper.unref();
	}

	#expire(): void {
		for (const [id, session] of this.#sessions) {
			if (Date.now() - session.lastAccess > SESSION_IDLE_MS) this.remove(id);
		}
	}

	async ensureSession(
		id: string,
		options: RemuxRequestOptions,
	): Promise<StartResult> {
		if (this.#closed || !isValidSessionId(id)) {
			return { ok: false, status: 400, error: "Invalid or closed session" };
		}
		// Cache metadata can expire between playlist refreshes. Only request
		// parameters identify the job, including headers and fractional seeks.
		const key = JSON.stringify([
			options.url,
			Object.entries(options.headers ?? {}).sort(),
			options.audioIndex,
			options.start,
			options.forceVideoTranscode,
		]);
		const existing = this.#sessions.get(id);
		if (existing) {
			if (existing.key !== key)
				return {
					ok: false,
					status: 409,
					error: "Playback session already in use",
				};
			existing.lastAccess = Date.now();
			if (existing.failure)
				return { ok: false, status: 502, error: existing.failure };
			if (existing.ready) return existing.ready;
		}
		this.#expire();
		if (this.#sessions.size >= MAX_SESSIONS) {
			return {
				ok: false,
				status: 429,
				error:
					"All streaming slots are in use. Close another player and retry.",
			};
		}
		const session: Session = {
			key,
			dir: "",
			lastAccess: Date.now(),
			master: masterPlaylist(options),
		};
		this.#sessions.set(id, session);
		session.ready = this.#prepare(id, session, options).catch((error) => {
			if (this.#sessions.get(id) === session) this.remove(id);
			return {
				ok: false as const,
				status: 502,
				error: mediaDetail(String(error)) || "Could not start FFmpeg",
			};
		});
		return session.ready;
	}

	async #prepare(
		id: string,
		session: Session,
		options: RemuxRequestOptions,
	): Promise<StartResult> {
		const deadline = Date.now() + READY_TIMEOUT_MS;
		const dir = mkdtempSync(path.join(tmpdir(), "nuvio-hls-"));
		session.dir = dir;
		const plan = buildHlsArgs(options, dir);
		const proc = spawn(resolveBinary("ffmpeg"), plan.args, {
			stdio: ["ignore", "ignore", "pipe"],
			windowsHide: true,
		});
		session.jobId = this.#registry.register("ffmpeg", proc, {
			sessionId: "hls:" + id,
		});
		let stderr = "";
		let failure = "";
		let ready = false;
		let exited = false;
		proc.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-8192);
		});
		proc.once("error", (error) => {
			failure = mediaDetail(error.message);
		});
		proc.once("close", (code, signal) => {
			exited = true;
			if (this.#sessions.get(id) !== session || session.dir !== dir) {
				this.#wipe(dir);
				return;
			}
			if (code !== 0) {
				failure ||= `FFmpeg exit ${code ?? signal}: ${mediaDetail(stderr) || "stream interrupted"}`;
				if (ready) {
					session.failure = failure;
					process.stderr.write(`[hls] ${failure}\n`);
				}
			}
		});
		const playlists = session.master
			? [
					"track_0.m3u8",
					...options.audioTracks!.map((_, i) => `track_${i + 1}.m3u8`),
				]
			: ["index.m3u8"];
		while (this.#sessions.get(id) === session) {
			if (failure || Date.now() >= deadline) break;
			if (
				playlists.every((name) => existsSync(path.join(dir, name))) &&
				existsSync(
					path.join(dir, session.master ? "seg_0_00000.ts" : "seg_00000.ts"),
				)
			) {
				ready = true;
				session.lastAccess = Date.now();
				return { ok: true, dir };
			}
			if (exited) break;
			await new Promise((resolve) => setTimeout(resolve, 80));
		}
		if (this.#sessions.get(id) !== session)
			return { ok: false, status: 410, error: "Playback session closed" };
		if (
			exited &&
			plan.videoEncoder === "videotoolbox" &&
			/videotoolbox|vtcompression|encoder|hardware|exit 187\b/i.test(failure)
		) {
			this.#wipe(dir);
			process.stderr.write(
				"[hls] VideoToolbox failed, retrying with libx264\n",
			);
			return this.#prepare(id, session, {
				...options,
				videoEncoder: "libx264",
			});
		}
		this.remove(id);
		const error =
			failure ||
			(exited
				? "FFmpeg produced no playable segments"
				: "Timed out preparing HLS after 30 seconds");
		process.stderr.write(`[hls] ${error}\n`);
		return { ok: false, status: exited ? 502 : 504, error };
	}

	failure(id: string): string | undefined {
		return this.#sessions.get(id)?.failure;
	}

	readPlaylist(id: string, token: string, name = "index.m3u8"): string | null {
		const session = this.#sessions.get(id);
		if (!session || !(name === "index.m3u8" || TRACK_RE.test(name)))
			return null;
		session.lastAccess = Date.now();
		const suffix = "?token=" + encodeURIComponent(token);
		if (name === "index.m3u8" && session.master) {
			return session.master.replace(/track_\d\.m3u8/g, (file) => file + suffix);
		}
		const file = path.join(session.dir, name);
		if (!existsSync(file)) return null;
		return readFileSync(file, "utf8")
			.split(/\r?\n/)
			.map((line) =>
				SEGMENT_FILE_RE.test(line.trim()) ? line.trim() + suffix : line,
			)
			.join("\n");
	}

	resolveSegmentPath(id: string, filename: string): string | null {
		const session = this.#sessions.get(id);
		if (!session || !isValidSegmentFilename(filename)) return null;
		session.lastAccess = Date.now();
		const file = path.join(session.dir, filename);
		return existsSync(file) ? file : null;
	}

	#wipe(dir: string): void {
		if (!dir) return;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Retry on process close. */
		}
	}

	remove(id: string): void {
		const session = this.#sessions.get(id);
		if (!session) return;
		this.#sessions.delete(id);
		if (session.jobId) this.#registry.kill(session.jobId);
		this.#wipe(session.dir);
	}

	cleanupAll(): void {
		this.#closed = true;
		clearInterval(this.#reaper);
		for (const id of this.#sessions.keys()) this.remove(id);
	}
}

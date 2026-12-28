import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { mediaDetail } from "./diagnostics.ts";
import { buildHlsArgs, resolveBinary } from "./media.ts";
import type { ProcessRegistry } from "./process-registry.ts";
import type { RemuxRequestOptions } from "./types.ts";

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SEGMENT_FILE_RE =
	/^(?:seg_(?:\d_)?\d{5,8}\.(?:ts|m4s)|init(?:_\d)?\.mp4)$/;
const TRACK_RE = /^track_\d\.m3u8$/;
const SESSION_IDLE_MS = 5 * 60 * 1000;
const READY_TIMEOUT_MS = 30_000;
const MAX_SESSIONS = 6;

type StartResult =
	| { ok: true; dir: string }
	| {
			ok: false;
			error: string;
			status: number;
			progress?: Record<string, unknown>;
	  };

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
	if (!tracks || tracks.length < 2) {
		return;
	}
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
	readonly #lifetime = new AbortController();

	constructor(registry: ProcessRegistry) {
		this.#registry = registry;
	}

	startReaper(): void {
		if (this.#reaper) {
			return;
		}
		this.#reaper = setInterval(() => this.#expire(), 30_000);
		this.#reaper.unref();
	}

	#expire(): void {
		for (const [id, session] of this.#sessions) {
			if (Date.now() - session.lastAccess > SESSION_IDLE_MS) {
				this.remove(id);
			}
		}
	}

	async ensureSession(
		id: string,
		options: RemuxRequestOptions,
	): Promise<StartResult> {
		if (this.#lifetime.signal.aborted || !isValidSessionId(id)) {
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
			options.allowHevcCopy,
		]);
		const existing = this.#sessions.get(id);
		if (existing) {
			if (existing.key !== key) {
				return {
					ok: false,
					status: 409,
					error: "Playback session already in use",
				};
			}
			existing.lastAccess = Date.now();
			if (existing.failure) {
				return { ok: false, status: 502, error: existing.failure };
			}
			if (existing.ready !== undefined) {
				return await existing.ready;
			}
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
			if (this.#sessions.get(id) === session) {
				this.remove(id);
			}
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
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		session.jobId = this.#registry.register("ffmpeg", proc, {
			sessionId: `hls:${id}`,
		});
		const started = Date.now();

		const mode = plan.videoEncoder ?? "copy";
		let ready = false;
		const job = observe(proc, session, {
			isReady: () => ready,
			isCurrent: () =>
				this.#sessions.get(id) === session && session.dir === dir,
			wipe: () => this.#wipe(dir),
		});
		const published = publicationCheck(session, options, dir, plan.args);
		while (this.#sessions.get(id) === session) {
			if (job.failure || Date.now() >= deadline) {
				break;
			}
			if (published()) {
				ready = true;
				process.stdout.write(
					`[hls] mode=${mode} audio=${options.audioIndex} firstSegmentMs=${Date.now() - started}\n`,
				);
				session.lastAccess = Date.now();
				return { ok: true, dir };
			}
			if (job.exited) {
				break;
			}
			// biome-ignore lint/performance/noAwaitInLoops: poll atomic playlist publication until the deadline
			await new Promise((resolve) => setTimeout(resolve, 40));
		}
		const { exited, failure, exitCode, speed, connected } = job.snapshot();
		if (this.#sessions.get(id) !== session) {
			return { ok: false, status: 410, error: "Playback session closed" };
		}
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
		const progress = {
			mode,
			elapsedMs: Date.now() - started,
			exitCode,
			speed,
			upstream: connected ? "media received" : "unknown",
			segments: readdirSync(dir).filter(
				(name) => name.startsWith("seg_") && SEGMENT_FILE_RE.test(name),
			).length,
		};
		this.remove(id);
		const error = startupError(job.snapshot(), mode);
		process.stderr.write(`[hls] ${error}\n`);
		return {
			ok: false,
			status: exited || failure.includes("HTTP") ? 502 : 504,
			error,
			progress,
		};
	}

	failure(id: string) {
		return this.#sessions.get(id)?.failure;
	}
	readPlaylist(id: string, token: string, name = "index.m3u8"): string | null {
		const session = this.#sessions.get(id);
		if (!(session && (name === "index.m3u8" || TRACK_RE.test(name)))) {
			return null;
		}
		session.lastAccess = Date.now();
		const suffix = `?token=${encodeURIComponent(token)}`;
		if (name === "index.m3u8" && session.master) {
			return session.master.replace(/track_\d\.m3u8/g, (file) => file + suffix);
		}
		const file = path.join(session.dir, name);
		if (!existsSync(file)) {
			return null;
		}
		return readFileSync(file, "utf8")
			.split(/\r?\n/)
			.map((line) =>
				SEGMENT_FILE_RE.test(line.trim())
					? line.trim() + suffix
					: line.replace(
							/^#EXT-X-MAP:URI="(init(?:_\d)?\.mp4)"/,
							(_, file) => `#EXT-X-MAP:URI="${file}${suffix}"`,
						),
			)
			.join("\n");
	}

	resolveSegmentPath(id: string, filename: string): string | null {
		const session = this.#sessions.get(id);
		if (!(session && isValidSegmentFilename(filename))) {
			return null;
		}
		session.lastAccess = Date.now();
		const file = path.join(session.dir, filename);
		return existsSync(file) ? file : null;
	}

	#wipe(dir: string): void {
		if (!dir) {
			return;
		}
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* Retry on process close. */
		}
	}

	remove(id: string): void {
		const session = this.#sessions.get(id);
		if (!session) {
			return;
		}
		this.#sessions.delete(id);
		if (session.jobId) {
			this.#registry.kill(session.jobId);
		}
		this.#wipe(session.dir);
	}

	cleanupAll(): void {
		this.#lifetime.abort();
		clearInterval(this.#reaper);
		for (const id of this.#sessions.keys()) {
			this.remove(id);
		}
	}
}

function observe(
	proc: import("node:child_process").ChildProcessByStdio<
		null,
		import("node:stream").Readable,
		import("node:stream").Readable
	>,
	session: Session,
	{
		isReady,
		isCurrent,
		wipe,
	}: { isReady: () => boolean; isCurrent: () => boolean; wipe: () => void },
) {
	let speed = "";
	let connected = false;
	let exitCode: number | null = null;
	proc.stdout.on("data", (data: Buffer) => {
		const text = data.toString();
		speed = text.match(/speed=\s*([\d.]+x)/)?.[1] ?? speed;
		if (/out_time_us=\d+/.test(text)) {
			connected = true;
		}
	});
	let stderr = "";
	let failure = "";

	let exited = false;
	proc.stderr.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString("utf8")).slice(-8192);
		const status = stderr.match(
			/(?:HTTP error |Server returned )(40[13]|404)\b/i,
		)?.[1];
		if (status) {
			failure = `Upstream CDN returned HTTP ${status}`;
		}
		if (/Operation timed out/i.test(stderr)) {
			failure = "Upstream CDN timed out while reading media";
		}
	});
	proc.once("error", (error) => {
		failure = mediaDetail(error.message);
	});
	proc.once("close", (code, signal) => {
		exitCode = code;
		exited = true;
		if (!isCurrent()) {
			wipe();
			return;
		}
		if (code !== 0) {
			const status = stderr.match(
				/(?:HTTP error |Server returned |HTTP )(\d{3})/i,
			)?.[1];
			if (status) {
				failure = `Upstream CDN returned HTTP ${status}`;
			}
			failure ||= `FFmpeg exit ${code ?? signal}: ${mediaDetail(stderr) || "stream interrupted"}`;
			if (isReady()) {
				session.failure = failure;
				process.stderr.write(`[hls] ${failure}\n`);
			}
		}
	});
	return {
		get failure() {
			return failure;
		},
		get exited() {
			return exited;
		},
		snapshot: () => ({ exited, failure, exitCode, speed, connected, stderr }),
	};
}
function startupError(
	{
		failure,
		exited,
		stderr,
		connected,
		speed,
	}: ReturnType<ReturnType<typeof observe>["snapshot"]>,
	mode: string,
) {
	return (
		failure ||
		(exited
			? "FFmpeg produced no playable segments"
			: mediaDetail(stderr) ||
				(connected
					? `No complete playlist after 30s (${mode} ${speed}). Try a smaller source or shorter keyframe interval.`
					: "Upstream stalled or timed out before FFmpeg reported media progress"))
	);
}

function publicationCheck(
	session: Session,
	options: RemuxRequestOptions,
	dir: string,
	args: string[],
) {
	const ext = args.includes("fmp4") ? "m4s" : "ts";
	const playlists = session.master
		? [
				"track_0.m3u8",
				...(options.audioTracks ?? []).map((_, i) => `track_${i + 1}.m3u8`),
			]
		: ["index.m3u8"];
	return () =>
		playlists.every((name) => existsSync(path.join(dir, name))) &&
		existsSync(
			path.join(dir, (session.master ? "seg_0_00000." : "seg_00000.") + ext),
		);
}

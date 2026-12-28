import { type ChildProcess, spawn } from "node:child_process";
import process from "node:process";

export type JobKind = "ffmpeg" | "ffprobe";

interface ManagedJob {
	id: string;
	kind: JobKind;
	sessionId: string | null;
	proc: ChildProcess;
	startedAt: number;
	maxRuntimeMs: number;
}

const DEFAULT_MAX_RUNTIME_MS = 6 * 60 * 60 * 1000;
const KILL_GRACE_MS = 800;

function terminateProcessTree(proc: ChildProcess): void {
	const pid = proc.pid;
	if (!pid || proc.exitCode !== null || proc.killed) {
		return;
	}
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.unref();
		} catch {
			proc.kill("SIGKILL");
		}
		return;
	}
	try {
		proc.kill("SIGTERM");
	} catch {
		return;
	}
	const timer = setTimeout(() => {
		if (proc.exitCode === null) {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Already exited.
			}
		}
	}, KILL_GRACE_MS);
	timer.unref();
}

/**
 * Centralized registry tracking every spawned `ffmpeg` / `ffprobe` child.
 * Ensures client disconnects, seeks, audio switches, idle timeouts, signals,
 * and `POST /shutdown` never leave zombie processes behind.
 */
export class ProcessRegistry {
	readonly #stopping = new Set<Promise<void>>();
	readonly #jobs = new Map<string, ManagedJob>();
	#counter = 0;
	#reaper: ReturnType<typeof setInterval> | null = null;

	startReaper(intervalMs = 30_000): void {
		if (this.#reaper) {
			return;
		}
		this.#reaper = setInterval(() => {
			const now = Date.now();
			for (const [id, job] of this.#jobs) {
				if (now - job.startedAt > job.maxRuntimeMs) {
					this.kill(id);
				}
			}
		}, intervalMs);
		this.#reaper.unref();
	}

	stopReaper(): void {
		if (this.#reaper) {
			clearInterval(this.#reaper);
			this.#reaper = null;
		}
	}

	register(
		kind: JobKind,
		proc: ChildProcess,
		options: { sessionId?: string | null; maxRuntimeMs?: number } = {},
	): string {
		this.#counter += 1;
		const id = `${kind}-${this.#counter}`;
		const job: ManagedJob = {
			id,
			kind,
			sessionId: options.sessionId ?? null,
			proc,
			startedAt: Date.now(),
			maxRuntimeMs: options.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS,
		};
		this.#jobs.set(id, job);
		const cleanup = () => {
			this.#jobs.delete(id);
		};
		proc.once("exit", cleanup);
		proc.once("error", cleanup);
		proc.once("close", cleanup);
		return id;
	}

	kill(id: string): boolean {
		const job = this.#jobs.get(id);
		if (!job) {
			return false;
		}
		this.#jobs.delete(id);
		const closed = new Promise<void>((resolve) => {
			job.proc.once("close", () => resolve());
		});
		this.#stopping.add(closed);
		void closed.then(() => this.#stopping.delete(closed));
		terminateProcessTree(job.proc);
		return true;
	}

	/** Kills any previous job belonging to the same playback session. */
	killBySession(sessionId: string): number {
		let count = 0;
		for (const [id, job] of this.#jobs) {
			if (job.sessionId === sessionId) {
				this.kill(id);
				count += 1;
			}
		}
		return count;
	}

	killAll(): number {
		const ids = [...this.#jobs.keys()];
		for (const id of ids) {
			this.kill(id);
		}
		return ids.length;
	}

	async drain() {
		await Promise.all(this.#stopping);
	}
	get activeCount(): number {
		return this.#jobs.size;
	}
}

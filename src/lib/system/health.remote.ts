import type { HealthStatus } from "#lib/nuvio/types.js";
import { getRequestEvent, query } from "$app/server";

export interface HealthReport {
	status: HealthStatus;
	latencyMs: number | null;
}

const HEALTH_TIMEOUT_MS = 4000;

/**
 * Nuvio API health, for the degraded-mode banner. Never throws: a failed or
 * timed-out probe is reported as `down` so the UI can still render.
 */
export const apiHealth = query(async (): Promise<HealthReport> => {
	const { locals } = getRequestEvent();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const result = await Promise.race([
			locals.nuvio.healthCheck(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("timeout")), HEALTH_TIMEOUT_MS);
			}),
		]);
		return { status: result.status, latencyMs: result.latency_ms };
	} catch {
		return { status: "down", latencyMs: null };
	} finally {
		clearTimeout(timer);
	}
});

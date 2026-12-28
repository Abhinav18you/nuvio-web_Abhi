import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mediaDetail } from "./diagnostics.ts";
import { isValidSegmentFilename } from "./hls-session.ts";
import { pairingWindow, savedPairingToken } from "./pairing.ts";
import { createCompanionServer } from "./server.ts";

describe("device pairing and media diagnostics", () => {
	it("keeps the pairing key across restarts and rejects invalid codes", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "nuvio-qa-"));
		const pairing = pairingWindow();
		const app = await createCompanionServer({
			host: "127.0.0.1",
			port: 0,
			token: savedPairingToken(dir),
			pairing,
		});
		try {
			const base = "http://127.0.0.1:" + app.port;
			const pair = (code: string) =>
				fetch(base + "/pair", {
					method: "POST",
					body: JSON.stringify({ code }),
				});
			expect((await pair("wrong")).status).toBe(401);
			const response = await (await pair(pairing.code)).json();
			expect(response.token === savedPairingToken(dir)).toBe(true);
			const health = (token: string) =>
				fetch(base + "/health", { headers: { "x-nuvio-token": token } });
			expect((await health("wrong")).status).toBe(401);
			expect((await health(response.token)).status).toBe(200);
		} finally {
			await app.shutdown();
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("limits access to segment filenames and redacts ffmpeg input details", () => {
		expect(isValidSegmentFilename("seg_2_00009.ts")).toBe(true);
		expect(isValidSegmentFilename("../seg_00009.ts")).toBe(false);
		expect(
			mediaDetail(
				"Authorization: secret\n403 Forbidden https://example.test/secret",
			),
		).toBe("403 Forbidden [source]");
	});
});

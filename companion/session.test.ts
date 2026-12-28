import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mediaDetail } from "./diagnostics.ts";
import { isValidSegmentFilename } from "./hls-session.ts";
import { buildHlsArgs } from "./media.ts";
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
			const base = `http://127.0.0.1:${app.port}`;
			const pair = (code: string) =>
				fetch(`${base}/pair`, {
					method: "POST",
					body: JSON.stringify({ code }),
				});
			expect((await pair("wrong")).status).toBe(401);
			const response = await (await pair(pairing.code)).json();
			expect(response.token === savedPairingToken(dir)).toBe(true);
			const health = (token: string) =>
				fetch(`${base}/health`, { headers: { "x-nuvio-token": token } });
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

it("uses HEVC fMP4 only when supported and permits an explicit fallback", () => {
	const opts = {
		url: "https://media.invalid/a.mkv",
		headers: { "user-agent": "Player", referer: "https://media.invalid/" },
		audioIndex: 0,
		start: 12.25,
		videoCodec: "hevc",
		audioCodec: "ac3",
		audioChannels: 6,
		allowHevcCopy: true,
		os: "linux" as const,
	};
	const { args, videoMode } = buildHlsArgs(opts, "/tmp");
	expect(videoMode).toBe("copy");
	expect(args).toEqual(
		expect.arrayContaining(["hvc1", "fmp4", "init.mp4", "/tmp/seg_%05d.m4s"]),
	);
	expect(args.slice(0, args.indexOf("-i"))).toEqual(
		expect.arrayContaining([
			"-ss",
			"12.250",
			"-user_agent",
			"Player",
			"referer: https://media.invalid/\r\n",
			"-multiple_requests",
			"-rw_timeout",
			"5M",
			"3M",
		]),
	);
	expect(
		buildHlsArgs({ ...opts, forceVideoTranscode: true }, "/tmp").args,
	).toEqual(expect.arrayContaining(["libx264", "ultrafast", "zerolatency"]));
	expect(isValidSegmentFilename("init_0.mp4")).toBe(true);
	expect(isValidSegmentFilename("seg_6_00001.m4s")).toBe(true);
	expect(isValidSegmentFilename("../init.mp4")).toBe(false);
});

it("redeems a device invitation once without revealing the persistent key", () => {
	const window = pairingWindow();
	const first = window.invite();
	const second = window.invite();
	expect(window.accept(first)).toBe(true);
	expect(window.accept(first)).toBe(false);
	expect(window.accept(second)).toBe(true);
	expect(window.accept(window.code)).toBe(true);
});

it("aligns audio and video at mid-GOP HLS seeks", () => {
	const input = {
		url: "https://media.invalid/file.mkv",
		audioIndex: 1,
		start: 1826.6,
		videoCodec: "h264",
		audioCodec: "aac",
		audioChannels: 2,
		allowHevcCopy: false,
		os: "macos" as const,
	};
	const copy = buildHlsArgs({ ...input, audioCodec: "ac3" }, "/tmp");
	expect(copy.args.slice(0, copy.args.indexOf("-i"))).toContain(
		"-noaccurate_seek",
	);
	const retry = buildHlsArgs({ ...input, forceVideoTranscode: true }, "/tmp");
	expect(retry.audioMode).toBe("transcode");
	expect(retry.args).not.toContain("-noaccurate_seek");
	expect(
		buildHlsArgs({ ...input, start: 0, forceVideoTranscode: true }, "/tmp")
			.audioMode,
	).toBe("copy");
});

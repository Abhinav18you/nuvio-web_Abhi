import { describe, expect, it } from "vitest";
import {
	companionSession,
	describeHlsError,
	movieDuration,
	playbackSessionId,
} from "./hls-playback.ts";

describe("companion HLS", () => {
	it("scopes cleanup to companion manifests and uses independent ids", () => {
		expect(playbackSessionId()).not.toBe(playbackSessionId());
		expect(companionSession("https://media.test/hls/a/index.m3u8")).toBeNull();
		expect(
			companionSession("http://localhost/hls/a/index.m3u8?url=x&token=y"),
		).toBeTruthy();
	});
	it("preserves FFmpeg errors and HTTP status while hiding input URLs", () => {
		const message = describeHlsError({
			type: "networkError",
			details: "manifestLoadError",
			networkDetails: {
				status: 502,
				response: JSON.stringify({
					error: "FFmpeg 403 https://example.test/?token=hidden",
				}),
			},
		} as unknown as Parameters<typeof describeHlsError>[0]);
		expect(message).toContain("HTTP 502");
		expect(message).toContain("FFmpeg 403");
		expect(message).not.toContain("hidden");
	});
});

it("keeps the full file duration across scans and rejects unavailable durations", () => {
	expect(movieDuration(null, 3600, 30)).toBe(3600);
	expect(movieDuration(Number.NaN, Number.POSITIVE_INFINITY, 0, -1)).toBeNull();
});

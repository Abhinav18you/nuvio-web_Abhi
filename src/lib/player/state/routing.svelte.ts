import { untrack } from "svelte";
import { toast } from "svelte-sonner";
import {
	buildCompanionSubtitleUrl,
	probeWithCompanion,
} from "#lib/companion/client.js";
import { companion } from "#lib/companion/config.svelte.js";
import type { CompanionProbe } from "#lib/companion/types.js";
import { m } from "#lib/i18n/index.js";
import {
	languageKey,
	preferredTrackIndex,
} from "#lib/player/audio-language.js";
import { browserCanPlayCodec } from "#lib/player/codec-support.js";
import {
	externalPlayerHandoff,
	prefersExternal,
} from "#lib/player/external-player.js";
import { playbackSessionId } from "#lib/player/hls-playback.js";
import type { AudioTrackOption } from "#lib/player/media.js";
import {
	diagnosePlaybackFailure,
	resolvePlaybackRoute,
} from "#lib/player/playback-router.js";
import { saveUiSettings } from "#lib/settings/settings.remote.js";
import { theme } from "#lib/settings/theme.svelte.js";
import type { SelectedStream } from "#lib/watch/playback.svelte.js";
import { browser } from "$app/env";

interface RoutingDeps {
	active: () => SelectedStream | null;
	streamUrl: () => string | null;
	offlineSrc: () => string | null;
	videoCodec: () => string | null;
	audioRisky: () => boolean;
	startTime: () => number;
	heading: () => string;
	languages: () => readonly string[];
	fallback: (position: number) => void;
}

class RoutingInputs {
	protected readonly deps: RoutingDeps;
	constructor(deps: RoutingDeps) {
		this.deps = deps;
	}
}
export class PlaybackRouting extends RoutingInputs {
	active = $derived(this.deps.active());
	streamUrl = $derived(this.deps.streamUrl());
	offlineSrc = $derived(this.deps.offlineSrc());
	videoCodec = $derived(this.deps.videoCodec());
	audioRisky = $derived(this.deps.audioRisky());
	codecVerdict = $derived(browserCanPlayCodec(this.videoCodec));
	allowHevcInBrowser = $derived(browserCanPlayCodec("HEVC") === "supported");

	// Settings send streams to an external app : the not-playable screen then
	// offers the handoff, plus "Try playing anyway in browser".
	preferExternal = $derived(
		browser &&
			prefersExternal(theme.current.externalPlayer, navigator.userAgent),
	);
	// Browser-first overrides and companion remux session state.
	forceBrowserTry = $state(false);
	forceProxy = $state(false);
	remuxRequested = $state(false);
	forceVideoTranscode = $state(false);
	remuxAudioIndex = $state<number>(0);
	remuxStartOffset = $state<number>(0);
	remuxSessionId = $state<string>(playbackSessionId());
	companionProbe = $state<CompanionProbe | null>(null);
	probePreferenceApplied = $state(false);
	scanned = $state<CompanionProbe | null>(null);
	scanning = $state(false);
	scanId = 0;
	rescan = async () => {
		const source = this.streamUrl;
		if (!source || this.scanning || !companion.connected) {
			return;
		}
		const id = ++this.scanId;
		this.scanning = true;
		const result = await probeWithCompanion(
			companion.config,
			source,
			this.active?.requestHeaders,
			{ deep: true },
		);
		if (id !== this.scanId) {
			return;
		}
		this.scanning = false;
		if (!result) {
			toast.error(m.player_audio_scan_failed());
			return;
		}
		if (result.audioTracks.length < 2) {
			toast.info(m.player_audio_single());
			return;
		}
		this.scanned = result;
	};
	get trackProbe() {
		return this.scanned ?? this.companionProbe;
	}

	probedUrl = $state<string | null>(null);
	constructor(deps: RoutingDeps) {
		super(deps);
		$effect(() => {
			void this.streamUrl;
			this.scanned = null;
			this.scanning = false;
			this.scanId++;
			this.remuxSessionId = playbackSessionId();
			this.remuxStartOffset = untrack(this.deps.startTime);
			this.remuxAudioIndex = 0;
			this.remuxRequested = false;
			this.forceVideoTranscode = false;
			this.companionProbe = null;
			this.probePreferenceApplied = false;
			this.probedUrl = null;
		});

		// Probe the active stream when companion mode is connected so multi-audio
		// (Hindi/English/AC-3/DTS/TrueHD) and embedded subtitles populate cleanly.
		$effect(() => {
			const targetUrl = this.streamUrl;
			const activeHeaders = this.active?.requestHeaders;
			const isOnline = companion.connected;
			const config = companion.config;
			if (
				!(browser && isOnline && targetUrl && /^https?:\/\//i.test(targetUrl))
			) {
				this.companionProbe = null;
				this.probePreferenceApplied = false;
				return;
			}
			if (this.offlineSrc || targetUrl.toLowerCase().includes(".m3u8")) {
				this.companionProbe = null;
				return;
			}
			let cancelled = false;
			void probeWithCompanion(config, targetUrl, activeHeaders).then(
				(result) => {
					if (cancelled) {
						return;
					}
					this.probedUrl = targetUrl;
					if (!result) {
						void this.rescan();
						return;
					}
					this.companionProbe = result;
					if (!this.probePreferenceApplied && result.audioTracks.length > 0) {
						this.probePreferenceApplied = true;
						const preferredIdx = preferredTrackIndex(
							result.audioTracks,
							this.deps.languages(),
						);
						if (preferredIdx !== -1) {
							this.remuxAudioIndex = result.audioTracks[preferredIdx].index;
						}
					}
				},
			);
			return () => {
				cancelled = true;
			};
		});
	}
	route = $derived(
		resolvePlaybackRoute({
			stream: this.active
				? {
						url: this.streamUrl,
						externalUrl: this.active.externalUrl,
						notWebReady: this.active.notWebReady,
						infoHash: this.active.infoHash,
						requestHeaders: this.active.requestHeaders,
						videoCodec: this.videoCodec,
					}
				: null,
			offlineSrc: this.offlineSrc,
			preferExternal: this.preferExternal,
			codecVerdict: this.codecVerdict,
			pageProtocol: browser ? window.location.protocol : "https:",
			companion: companion.config,
			companionOnline: companion.connected,
			forceBrowserTry: this.forceBrowserTry,
			forceProxy: this.forceProxy,
			remuxRequested: this.remuxRequested,
			forceVideoTranscode: this.forceVideoTranscode,
			audioIndex: this.remuxAudioIndex,
			startAt: this.remuxStartOffset,
			sessionId: this.remuxSessionId,
			probe: this.remuxRequested ? this.trackProbe : this.companionProbe,
			allowHevcInBrowser: this.allowHevcInBrowser,
		}),
	);

	codecBlocked = $derived(
		this.route.mode === "blocked" && this.route.reason === "codec",
	);
	// Wait for track metadata before starting FFmpeg. Starting a provisional
	// remux would open the same upstream twice and race the real manifest.
	waitingForProbe = $derived(
		this.route.mode === "companion-remux" &&
			this.streamUrl &&
			!this.streamUrl.toLowerCase().includes(".m3u8") &&
			this.probedUrl !== this.streamUrl,
	);
	playableSrc = $derived(
		this.route.mode === "direct" ||
			this.route.mode === "companion-proxy" ||
			this.route.mode === "companion-remux"
			? this.route.src
			: null,
	);

	companionAudioTracks = $derived<AudioTrackOption[]>(
		companion.connected && this.trackProbe
			? this.trackProbe.audioTracks.map((track) => ({
					id: track.index,
					label:
						track.title ||
						track.language ||
						m.player_audio_track_fallback({ number: track.index + 1 }),
					language: track.language,
					codec: track.codec,
					channels: track.channels,
					default: track.default,
					original: track.original,
					source: "companion" as const,
				}))
			: [],
	);

	companionSubtitles = $derived.by(() => {
		const source = this.streamUrl;
		return companion.connected && this.companionProbe && source
			? this.companionProbe.subtitleTracks
					.filter((track) => track.textBased)
					.map((track) => ({
						id: `companion:${track.index}`,
						lang: track.language || "und",
						url:
							buildCompanionSubtitleUrl(
								companion.config,
								source,
								track.index,
								this.active?.requestHeaders,
							) ?? "",
						addonName: track.title || m.player_subtitle_embedded(),
					}))
					.filter((entry) => entry.url !== "")
			: [];
	});
	selectCompanionAudio = (index: number, currentTime: number) => {
		this.remuxAudioIndex = index;
		this.remuxStartOffset = Math.max(0, currentTime);
		this.remuxRequested = true;
		this.remuxSessionId = playbackSessionId();
	};

	seekCompanionStream = (targetTime: number, audioIndex: number) => {
		if (audioIndex >= 0) {
			this.remuxAudioIndex = audioIndex;
		}
		this.remuxStartOffset = Math.max(0, targetTime);
		this.remuxRequested = true;
		this.remuxSessionId = playbackSessionId();
	};

	handleUnplayable = (position: number, message: string) => {
		// When the companion server is online, automatically escalate from
		// direct/proxy -> HLS remux (copy H.264 / transcode others) -> forced
		// H.264/AAC transcode (only if the previous HLS attempt copied video).
		if (companion.connected && this.streamUrl && !this.offlineSrc) {
			if (this.route.mode !== "companion-remux") {
				this.remuxStartOffset = Math.max(0, position);
				this.remuxRequested = true;
				this.remuxSessionId = playbackSessionId();
				return;
			}
			const activeVideoCodec = (
				this.companionProbe?.videoCodec ?? this.videoCodec
			)?.toLowerCase();
			if (
				!this.forceVideoTranscode &&
				(activeVideoCodec === "h264" ||
					(activeVideoCodec === "hevc" && this.allowHevcInBrowser)) &&
				!/networkError|HTTP |stalled/.test(message)
			) {
				this.remuxStartOffset = Math.max(0, position);
				this.forceVideoTranscode = true;
				this.remuxSessionId = playbackSessionId();
				return;
			}
		}
		this.deps.fallback(position);
	};

	persistAudioLanguage = (language: string) => {
		const normalized = languageKey(language);
		if (!normalized) {
			return;
		}
		if (languageKey(theme.current.audioLanguage) === normalized) {
			return;
		}
		const next = { ...theme.current, audioLanguage: normalized };
		theme.preview(next);
		void saveUiSettings(next).catch(() => undefined);
	};

	escalationReason = $derived.by(() => {
		if (companion.connected) {
			return null;
		}
		const diagnosis = diagnosePlaybackFailure({
			hasRequestHeaders: Boolean(
				this.active?.requestHeaders &&
					Object.keys(this.active.requestHeaders).length > 0,
			),
			audioRisky: this.audioRisky,
			notWebReady: Boolean(this.active?.notWebReady),
			isPlainHttp: Boolean(this.active?.url?.startsWith("http://")),
			pageProtocol: browser ? window.location.protocol : "https:",
			videoCodec: this.videoCodec,
		});
		switch (diagnosis) {
			case "headers":
				return m.player_escalate_headers();
			case "mixed-content":
				return m.player_escalate_mixed();
			case "audio-codec":
				return m.player_escalate_audio();
			case "not-web-ready":
				return m.player_escalate_not_web_ready();
			case "video-codec":
				return m.player_escalate_video({ codec: this.videoCodec ?? "" });
			default:
				return m.player_escalate_cors();
		}
	});
	// A stream that can't play here (P2P-only, or a codec this browser lacks) but
	// has a direct URL : hand it to an external player, or let the viewer copy
	// it. `playerLink` is null on desktop, where no player registers a URL
	// scheme, so there the copy button is the handoff.
	externalLink = $derived(
		this.active && this.route.mode === "blocked"
			? (this.active.url ?? this.active.externalUrl)
			: null,
	);
	// What "play in an external player" can actually do here: a deep link
	// (mobile), a `magnet:` (P2P sources : the OS's torrent app, and the only
	// thing a magnet-only stream *can* hand over), or copying the URL on
	// desktop, where no player registers a scheme. Never nothing while the
	// copy above promises one.
	handoff = $derived(
		browser && this.active
			? externalPlayerHandoff(
					{
						url: this.active.url,
						externalUrl: this.active.externalUrl,
						infoHash: this.active.infoHash,
						name: this.active.label ?? this.deps.heading(),
					},
					navigator.userAgent,
					theme.current.externalPlayer,
				)
			: null,
	);

	playExternally = async () => {
		if (this.handoff?.kind !== "copy") {
			return;
		}
		try {
			await navigator.clipboard.writeText(this.handoff.url);
			this.copied = true;
			toast.success(m.watch_link_copied_paste());
			setTimeout(() => (this.copied = false), 2000);
		} catch {
			toast.error(m.watch_copy_failed());
		}
	};

	copied = $state(false);
	copyStreamLink = async () => {
		if (!this.externalLink) {
			return;
		}
		try {
			await navigator.clipboard.writeText(this.externalLink);
			this.copied = true;
			toast.success(m.watch_stream_link_copied());
			setTimeout(() => (this.copied = false), 2000);
		} catch {
			toast.error(m.watch_copy_failed());
		}
	};

	tryBrowser = () => {
		this.forceBrowserTry = true;
	};
	replay = () => {
		this.remuxStartOffset = 0;
		this.remuxSessionId = playbackSessionId();
	};
	reset = () => {
		this.forceBrowserTry = false;
		this.forceProxy = false;
		this.remuxRequested = false;
		this.forceVideoTranscode = false;
		this.remuxAudioIndex = 0;
		this.remuxStartOffset = untrack(this.deps.startTime);
	};
	retry = () => {
		if (this.route.mode !== "companion-remux") {
			this.remuxRequested = true;
		} else {
			this.forceVideoTranscode = true;
		}
		this.remuxSessionId = playbackSessionId();
	};
}

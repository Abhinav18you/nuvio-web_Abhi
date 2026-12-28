<script lang="ts">
	import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
	import CopyIcon from "@lucide/svelte/icons/copy";
	import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
	import PlayIcon from "@lucide/svelte/icons/play";
	import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
	import ServerIcon from "@lucide/svelte/icons/server";
	import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
	import { untrack } from "svelte";
	import { similarTitles } from "#lib/addons/addons.remote.js";
	import { companion } from "#lib/companion/config.svelte.js";
	import { Button } from "#lib/components/ui/button/index.js";
	import { streamed } from "#lib/core/stream.svelte.js";
	import { pageTitle } from "#lib/core/title.svelte.js";
	import { mpvDownloadUrl } from "#lib/downloads/files.js";
	import { downloads, playbackUrl } from "#lib/downloads/manager.svelte.js";
	import { playbackSubtitles } from "#lib/downloads/subtitles.js";
	import { m } from "#lib/i18n/index.js";
	import PlayerEndPanel from "#lib/player/components/end-panel.svelte";
	import PlayerEpisodesPanel from "#lib/player/components/episodes-panel.svelte";
	import MpvScreen from "#lib/player/components/mpv-screen.svelte";
	import PlaybackLoading from "#lib/player/components/playback-loading.svelte";
	import VideoPlayer from "#lib/player/components/video-player.svelte";
	import { mpvSubtitles } from "#lib/player/desktop-mpv.js";
	import { createMpvFallback } from "#lib/player/state/mpv-fallback.svelte.js";
	import { PlaybackRouting } from "#lib/player/state/routing.svelte.js";
	import { saveUiSettings } from "#lib/settings/settings.remote.js";
	import { theme } from "#lib/settings/theme.svelte.js";
	import type { UiSettings } from "#lib/settings/ui-settings.js";
	import { sync } from "#lib/sync/store.svelte.js";
	import { createDebridWait } from "#lib/watch/debrid-wait.svelte.js";
	import { createPickedLanguages } from "#lib/watch/picked-languages.svelte.js";
	import {
		audioRiskyHere,
		lastPlayed,
		playbackHandoff,
		recallLink,
		recallPick,
		rememberLink,
		rememberPick,
		type SelectedStream,
		selectedStream,
	} from "#lib/watch/playback.svelte.js";
	import {
		assemblePlaybackContext,
		parseVideoId,
		resumePoint,
		resumeRowFor,
		titleProgressFor,
	} from "#lib/watch/playback-context.js";
	import { sourcesPanel } from "#lib/watch/sources-panel.svelte.js";
	import {
		describeStream,
		matchStream,
		pickBingeStream,
		pickPreferredStream,
		type ResolvedStream,
		riskyVideoCodec,
	} from "#lib/watch/stream-format.js";
	import { resolveStreams } from "#lib/watch/watch.remote.js";
	import { EMPTY_PROVIDERS } from "#lib/watch/watch-providers.js";
	import { watchProviders } from "#lib/watch/watch-providers.remote.js";
	import WatchProvidersList from "#lib/watch/watch-providers-list.svelte";
	import { browser } from "$app/env";
	import { goto, replaceState } from "$app/navigation";
	import { resolve } from "$app/paths";
	import { page } from "$app/state";

	let { data } = $props();

	const type = $derived(page.params.type ?? "movie");
	const id = $derived(page.params.id ?? "");
	// Everything progress needs is in the URL: saves and the resume lookup
	// never wait on the meta.
	const parsed = $derived(parseVideoId(type, id));
	const episodeTag = $derived(
		type === "series" && parsed.season != null && parsed.episode != null
			? `S${parsed.season}E${parsed.episode}`
			: null,
	);

	// Meta / resume / next-episode context comes from the load, streamed, so
	// the player shell still paints on navigation but doesn't then pay for a
	// client round trip to find out what it's playing.
	const contextStream = streamed(
		() => data.context,
		null as Awaited<typeof data.context>,
	);
	type PlaybackCtx = NonNullable<Awaited<typeof data.context>>;
	const upcomingStream = streamed(() => data.upcoming, null);
	// Resume: the local sync store answers instantly (and knows this tab's
	// latest save); the streamed server pull covers a cold store.
	const resumeStream = streamed(() => data.resume, null);
	// Any key spelling counts (an episode marked from /detail under the URL
	// id); saves still go under this video's own progress key.
	const localResume = $derived(
		resumePoint(resumeRowFor(sync.progress, type, id)),
	);
	const resume = $derived(localResume ?? resumeStream.current);
	// Until the resume position is known, a save could overwrite it with the
	// first few seconds of a fresh start.
	const resumeKnown = $derived(
		localResume !== null || sync.authoritative || resumeStream.ready,
	);
	const contextReady = $derived(contextStream.ready);
	const contextFallback = $derived({
		...assemblePlaybackContext({ type, id, meta: undefined }),
		heading: m.common_loading(),
	});
	const context = $derived<PlaybackCtx>(
		contextStream.current ?? contextFallback,
	);

	$effect(() => {
		if (contextReady) {
			pageTitle.set(context.heading);
		}
	});

	// The source drawer, shared with /detail through the (watch) layout.
	function openSources() {
		sourcesPanel.open(type, id, selection);
	}

	// In-player episode drawer (series only).
	let episodesOpen = $state(false);
	const isSeries = $derived(context.metaType === "series");
	const hasEpisodes = $derived(isSeries && context.episodes.length > 0);
	const nextVideoId = $derived(context.next?.videoId ?? null);
	$effect(() => {
		void page.params.id;
		episodesOpen = false;
	});

	// Matched by (season, episode) as well as id, so rows saved under a
	// namespaced episode id and rows marked from the detail page both count.
	// Local only: empty until the sync store has loaded, milliseconds in.
	const episodeProgress = $derived(
		hasEpisodes
			? titleProgressFor(
					sync.progress,
					type,
					context.contentId,
					context.episodes.map((entry) => ({
						id: entry.videoId,
						title: entry.title,
						season: entry.season,
						episode: entry.episode,
					})),
				)
			: {},
	);

	function playVideo(videoId: string) {
		episodesOpen = false;
		bingeFrom = null;
		void goto(playerHref(videoId));
	}

	// A finished download of this video plays from disk, whatever was picked.
	const download = $derived(downloads.find(id));
	const offlineSrc = $derived(download ? playbackUrl(download) : null);

	// What a reload must bring back rides in the query string : the stream (by
	// key, see `rememberPick`), the position, the boost and the audio track. Read
	// once per video; the writes below never re-trigger it.
	const restored = $derived.by(() => {
		void id;
		return untrack(() => {
			const query = page.url.searchParams;
			const number = (name: string) =>
				query.has(name) && Number.isFinite(Number(query.get(name)))
					? Number(query.get(name))
					: null;
			return {
				stream: query.get("stream"),
				time: number("t"),
				boost: number("boost"),
				audio: number("audio"),
			};
		});
	});

	function setQuery(patch: Record<string, string | null>) {
		if (!browser) {
			return;
		}
		const url = new URL(location.href);
		for (const [name, value] of Object.entries(patch)) {
			if (value === null) {
				url.searchParams.delete(name);
			} else {
				url.searchParams.set(name, value);
			}
		}
		if (url.href === location.href) {
			return;
		}
		try {
			replaceState(url, page.state);
		} catch {
			// router not up yet : the next progress tick writes it
		}
	}

	// The stream just picked in the drawer; else the one the URL names; else the
	// tab's last pick; else a remembered link (if "reuse last link" is on and
	// it's still fresh); else resolve one here on a cold load.
	const handed = $derived(
		playbackHandoff.fresh(id) ??
			recallPick(id, restored.stream, theme.current.linkCacheDays) ??
			playbackHandoff.take(id) ??
			(theme.current.reuseLastLink
				? recallLink(id, theme.current.linkCacheDays)
				: null),
	);
	// The load resolves them; a URL naming a stream this browser doesn't hold
	// (opened elsewhere), or a retry, asks from here.
	const loadedStreams = streamed(
		() => data.streams ?? undefined,
		null as ResolvedStream[] | null,
	);
	let retried = $state(false);
	const streamsQuery = $derived(
		handed || offlineSrc || !(retried || data.streams === null)
			? undefined
			: resolveStreams({ type, id }),
	);
	const streams = $derived(
		streamsQuery
			? (streamsQuery.current?.streams ?? null)
			: loadedStreams.current,
	);
	// The release the previous episode played, for the next one to stay on.
	let bingeFrom = $state.raw<SelectedStream | null>(null);
	const autoStream = $derived(
		matchStream(streams ?? [], lastPlayed(id)) ??
			pickBingeStream(streams ?? [], bingeFrom) ??
			pickPreferredStream(streams ?? [], theme.current.preferredQuality),
	);

	const active = $derived(
		handed ??
			(autoStream
				? selectedStream(id, autoStream, describeStream(autoStream).title)
				: null),
	);

	// The chosen stream's label names a video codec (HEVC / AV1 / Xvid); ask the
	// browser whether it can actually decode it before we bother mounting <video>.
	const videoCodec = $derived(
		handed
			? handed.videoCodec
			: autoStream
				? riskyVideoCodec(autoStream)
				: null,
	);
	const debrid = createDebridWait(() =>
		offlineSrc || !active?.debridDownload ? null : active,
	);
	// Held back while the source downloads on debrid.
	const streamUrl = $derived(debrid.waiting ? null : (active?.url ?? null));

	// The chosen stream's label hints at a codec the browser can't decode for
	// audio : used to make the player's no-sound detection more eager.
	const audioRisky = $derived(
		handed
			? handed.audioRisky
			: autoStream
				? audioRiskyHere(autoStream)
				: false,
	);

	const playback = new PlaybackRouting({
		active: () => active,
		streamUrl: () => streamUrl,
		videoCodec: () => videoCodec,
		offlineSrc: () => offlineSrc,
		startTime: () => startTime,
		languages: () => picked.audio,
		audioRisky: () => audioRisky,
		heading: () => context.heading,
		fallback: (position) => {
			if (mpv.available) {
				mpv.play(position);
			}
		},
	});
	const route = $derived(playback.route);
	// The stream fan-out rejected (addon host down, CORS, network) : a distinct
	// state from "still loading" so the shell can offer a retry instead of
	// spinning forever.
	const streamsError = $derived(
		!handed &&
			(streamsQuery
				? streamsQuery.error != null
				: loadedStreams.ready && loadedStreams.current === null),
	);
	const resolving = $derived(!(handed || streams || streamsError));

	function retryStreams() {
		if (streamsQuery) {
			void streamsQuery.refresh();
		} else {
			retried = true;
		}
	}

	// Official "where to watch" : the fallback when no addon stream plays here.
	const providersQuery = $derived(
		contextReady
			? watchProviders({
					title: context.heading,
					year: Number((context.info.releaseInfo ?? "").slice(0, 4)) || null,
					imdbId: /^tt\d+$/.test(context.contentId) ? context.contentId : null,
					region: theme.current.watchRegion,
				})
			: undefined,
	);
	const providers = $derived(providersQuery?.current ?? EMPTY_PROVIDERS);
	const officialCta = $derived(providers.stream[0] ?? null);

	// Bumped by "Watch again" to remount the player and replay from the start.
	let replayNonce = $state(0);

	// Once this page has reported progress, the URL's position is history : a
	// player remounted on another source resumes from the saved one.
	let progressed = $state(false);

	// Always pick up where the viewer left off : no "resume vs start over" prompt.
	// The URL's own position (a reload) beats the saved one. "Watch again"
	// (replayNonce > 0) restarts from the top.
	const startTime = $derived(
		replayNonce > 0
			? 0
			: ((progressed ? null : restored.time) ??
					(resume ? resume.position / 1000 : 0)),
	);

	// Boost and audio track as the viewer last set them, for the query string
	// and for a player remounted on another source.
	const restoredSettings = () => ({
		boost: restored.boost ?? 1,
		audio: restored.audio,
		subtitleOffset: 0,
	});
	let playbackSettings = $state(untrack(restoredSettings));
	$effect(() => {
		playbackSettings = restoredSettings();
	});

	// The languages to start on : the viewer's pick, carried across episodes,
	// then the profile's.
	const picked = createPickedLanguages({
		settings: () => theme.current,
		appAudio: () => data.appAudio,
		deviceLanguages: () => (browser ? navigator.languages : []),
	});

	// "S1E2 · Name" from the meta, never the stream's release name (that lives
	// in the Sources drawer). Addons that don't name episodes send "Episode 2",
	// which would only repeat the tag.
	const episodeName = $derived(
		context.info.episodeTitle &&
			!/^episode\s*\d+$/i.test(context.info.episodeTitle.trim())
			? context.info.episodeTitle
			: null,
	);
	const subheading = $derived(
		episodeTag && episodeName ? `${episodeTag} · ${episodeName}` : episodeTag,
	);
	const playerInfo = $derived({
		...context.info,
		episodeTitle: episodeTag
			? (episodeName ?? m.watch_episode_n({ number: parsed.episode ?? 0 }))
			: null,
	});

	const subtitles = streamed(() => data.subtitles, []);

	function saveSubtitleAppearance(patch: Partial<UiSettings>) {
		const next = { ...theme.current, ...patch };
		theme.preview(next);
		void saveUiSettings(next);
	}

	let linkRemembered = false;

	const selection = $derived<SelectedStream | null>(
		active?.url
			? {
					videoId: id,
					url: active.url,
					externalUrl: active.externalUrl ?? null,
					notWebReady: Boolean(active.notWebReady),
					label: active.label ?? context.heading,
					addonName: active.addonName ?? "",
					infoHash: active.infoHash ?? null,
					audioRisky,
					videoRisky: videoCodec !== null,
					videoCodec,
					bingeGroup: active.bingeGroup ?? null,
					requestHeaders: active.requestHeaders,
				}
			: null,
	);

	// Name the playing stream and the player settings in the URL. An audio track
	// index means nothing on another stream, so a new stream drops it.
	let namedStream: string | null = null;
	$effect(() => {
		if (!selection) {
			return;
		}
		const key = untrack(() => rememberPick(selection));
		if (namedStream !== null && namedStream !== key) {
			playbackSettings.audio = null;
		}
		namedStream = key;
		const { boost, audio } = playbackSettings;
		setQuery({
			stream: key,
			boost: boost > 1 ? String(boost) : null,
			audio: audio === null ? null : String(audio),
		});
	});

	// Bound to the video the player mounted for: its last save can land after
	// a navigation, and must neither go under the new id nor touch the new URL.
	function progressReporter() {
		const path = page.url.pathname;
		const stream = selection;
		const record = {
			contentId: parsed.contentId,
			contentType: type === "series" ? ("series" as const) : ("movie" as const),
			videoId: id,
			season: parsed.season ?? null,
			episode: parsed.episode ?? null,
		};
		let known = false;
		return (position: number, duration: number) => {
			if (page.url.pathname === path) {
				known ||= resumeKnown;
				progressed = true;
				setQuery({ t: String(Math.floor(position)) });
				// First progress tick means the stream actually played : remember its
				// URL for "reuse last link".
				if (!linkRemembered && position > 2 && stream) {
					linkRemembered = true;
					rememberLink(stream);
				}
			}
			if (!known) {
				return;
			}
			sync.saveProgress({
				...record,
				position: position * 1000,
				duration: duration * 1000,
			});
		};
	}

	function playerHref(videoId: string): string {
		return resolve(`player/series/${encodeURIComponent(videoId)}`);
	}

	// Detail page keys on the base content id, not an episode's `video_id`.
	const detailHref = $derived(
		resolve(
			`detail/${encodeURIComponent(type)}/${encodeURIComponent(context.contentId)}`,
		),
	);

	// Intro / outro timestamps (TheIntroDB) : power "Skip intro" and the
	// outro handoff (next-episode card / end-of-show panel).
	const segmentsStream = streamed(() => data.segments, null);
	const segments = $derived(segmentsStream.current);

	// Two end states: "up next" (there is a next episode) and "end of show"
	// (there isn't : shrink the player, show suggestions).
	let upNextVisible = $state(false);
	let upNextCountdown = $state<number | null>(null);
	let countdownTimer: ReturnType<typeof setInterval> | undefined;
	let endOfShow = $state(false);

	const suggestionsQuery = $derived(
		endOfShow
			? similarTitles({
					type: context.metaType,
					id: context.contentId,
					genres: context.genres,
				})
			: undefined,
	);

	const suggestions = $derived(
		(suggestionsQuery?.current?.metas ?? []).slice(0, 12),
	);

	function cancelUpNext() {
		clearInterval(countdownTimer);
		upNextCountdown = null;
		upNextVisible = false;
	}

	function goToNext() {
		const target = context.next;
		cancelUpNext();
		if (target) {
			bingeFrom = selection;
			void goto(playerHref(target.videoId));
		}
	}

	function openUpNext() {
		if (!context.next || upNextVisible) {
			return;
		}
		upNextVisible = true;
		if (theme.current.autoPlayNext) {
			upNextCountdown = 10;
			countdownTimer = setInterval(() => {
				upNextCountdown = (upNextCountdown ?? 1) - 1;
				if (upNextCountdown <= 0) {
					goToNext();
				}
			}, 1000);
		}
	}

	// True once the video element actually fired `ended` (vs. just crossing the
	// outro timestamp mid-credits) : gates the "Back to video" affordance.
	let trueEnd = $state(false);

	// Fired once when playback reaches the credits, and again on the real `ended`
	// event as a fallback (when there's no outro timestamp).
	function reachedEnd(ended = false) {
		if (ended) {
			trueEnd = true;
		}
		if (context.next && !ended && theme.current.autoSkipSegments) {
			goToNext();
		} else if (context.next) {
			openUpNext();
		} else {
			endOfShow = true;
		}
	}

	// The end-of-show takeover shouldn't leave the credits blaring under it.
	$effect(() => {
		if (endOfShow) {
			document.querySelector("video")?.pause();
		}
	});

	// Dismiss the takeover and keep watching from where we are (post-credits
	// scene, or just finishing the credits).
	function backToVideo() {
		endOfShow = false;
		cancelUpNext();
		queueMicrotask(() => void document.querySelector("video")?.play());
	}

	function watchAgain() {
		setQuery({ t: null });
		endOfShow = false;
		trueEnd = false;
		cancelUpNext();
		playback.replay();
		replayNonce += 1;
	}

	$effect(() => {
		void page.params.id;
		endOfShow = false;
		replayNonce = 0;
		trueEnd = false;
		linkRemembered = false;
		namedStream = null;
		progressed = false;
		retried = false;
		playback.reset();
		return cancelUpNext;
	});

	// Leaving the player always lands on this title's detail page. `history.back()`
	// is a guess : it can bounce to whatever was open before, or out of the app
	// when the player was opened directly : and the old fallback used the *video*
	// id, so an episode (`tt0903747:1:1`) built a detail URL for a title that
	// doesn't exist. `replaceState` so the player doesn't sit in the history for
	// the browser's own back button to return to.
	function goBack() {
		void goto(
			resolve(
				`detail/${encodeURIComponent(context.metaType)}/${encodeURIComponent(context.contentId)}`,
			),
			{ replaceState: true },
		);
	}

	const mpv = createMpvFallback({
		url: () => (offlineSrc ? mpvDownloadUrl(download) : streamUrl),
		request: () => ({
			title: [context.heading, subheading].filter(Boolean).join(" · "),
			headers: offlineSrc ? undefined : active?.requestHeaders,
			subtitles: mpvSubtitles(subtitles.current, picked.subtitles),
		}),
		blocked: () =>
			Boolean(
				mpv.available &&
					active &&
					route.mode === "blocked" &&
					route.reason !== "external-preferred",
			),
		ready: () => resumeKnown,
		start: () => startTime,
		reporter: progressReporter,
	});
</script>

<!-- Always the dark palette: video is dark media, and the panels, pills and
     scrims inside use theme tokens that went pale in light mode. The accent /
     AMOLED attributes repeat the root's because `.dark` redeclares them. -->
<div
  class="dark fixed inset-0 z-40 flex items-center justify-center bg-black text-white"
  data-player
  data-accent={theme.current.accent}
  data-amoled={theme.current.darkStyle === "amoled" ? "true" : undefined}
>
  <h1 class="sr-only">{context.heading}</h1>

  {#if (!playback.playableSrc || mpv.pending) && !mpv.shown?.embedded}
    <button
      type="button"
      onclick={goBack}
      class="absolute top-4 left-4 z-20 flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-sm font-medium ring-1 ring-white/15 backdrop-blur-md transition hover:bg-white/20"
    >
      <ArrowLeftIcon class="size-4" /> {m.common_back()}
    </button>
  {/if}

  {#if (!playback.playableSrc || mpv.shown) && !mpv.shown?.embedded && (context.background ?? context.poster)}
    <img
      src={context.background ?? context.poster}
      alt=""
      class="pointer-events-none absolute inset-0 size-full scale-105 object-cover opacity-25 blur-[2px]"
    />
  {/if}

  {#if mpv.shown}
    <MpvScreen
      {mpv}
      title={context.heading}
      {subheading}
      onBack={goBack}
      onSources={openSources}
      subtitles={subtitles.current}
      preferredLanguage={picked.subtitles}
      audioLanguages={picked.audio}
      subtitleSize={theme.current.subtitleSize}
      subtitleColor={theme.current.subtitleColor}
      subtitleBackground={theme.current.subtitleBackground}
      subtitleOutline={theme.current.subtitleOutline}
      onSubtitleAppearance={saveSubtitleAppearance}
      introStart={segments?.intro?.start ?? null}
      introEnd={segments?.intro?.end ?? null}
      outroStart={segments?.credits?.start ?? null}
      onOutro={() => reachedEnd(false)}
      onEpisodes={hasEpisodes ? () => (episodesOpen = true) : undefined}
      onNext={nextVideoId ? goToNext : undefined}
      onPlaybackSettings={picked.pick}
    />
  {:else if mpv.pending}
    <PlaybackLoading
      backdrop={context.background ?? context.poster}
      logo={context.logo}
      title={context.heading}
      certification={context.certification}
      genres={context.genres}
      label={m.player_loading_stream()}
    />
  {:else if playback.waitingForProbe}
    <PlaybackLoading title={context.heading} label={m.player_loading_stream()} />
  {:else if playback.playableSrc}
    {#if endOfShow}
      <PlayerEndPanel
        heading={context.heading}
        {detailHref}
        {suggestions}
        onBack={goBack}
        onWatchAgain={watchAgain}
        onResume={trueEnd ? undefined : backToVideo}
        upcoming={upcomingStream.current}
      />
    {/if}

    {#key `${playback.playableSrc}:${replayNonce}`}
      <VideoPlayer
        src={playback.playableSrc}
        fill
        drawerOpen={Boolean(sourcesPanel.target) || episodesOpen}
        poster={context.background ?? context.poster}
        posterImage={context.poster}
        info={playerInfo}
        {detailHref}
        logo={context.logo}
        title={context.heading}
        {subheading}
        startTime={route.mode === "companion-remux" ? 0 : startTime}
        subtitles={[
          ...(offlineSrc && download ? playbackSubtitles(download) : []),
          ...playback.companionSubtitles,
          ...subtitles.current,
        ]}
        certification={context.certification}
        genres={context.genres}
        touchGestures={theme.current.touchGestures}
        subtitleSize={theme.current.subtitleSize}
        subtitleColor={theme.current.subtitleColor}
        subtitleBackground={theme.current.subtitleBackground}
        subtitleOutline={theme.current.subtitleOutline}
        preferredLanguage={picked.subtitles}
        audioLanguages={picked.audio}
        initialAudioTrack={playbackSettings.audio}
        initialBoost={playbackSettings.boost}
        initialSubtitleOffset={playbackSettings.subtitleOffset}
        onPlaybackSettings={(patch) => {
          if (patch.audioTrack != null) playback.rememberAudio(patch.audioTrack);
          picked.pick(patch);
          if (patch.audioLanguage) {
            playback.persistAudioLanguage(patch.audioLanguage);
          }
          playbackSettings = {
            boost: patch.boost ?? playbackSettings.boost,
            audio: patch.audioTrack ?? playbackSettings.audio,
            subtitleOffset:
              patch.subtitleOffset ?? playbackSettings.subtitleOffset,
          };
        }}
        externalAudioTracks={playback.companionAudioTracks}
        onScanAudio={companion.connected && !offlineSrc && streamUrl ? playback.rescan : undefined}
        scanningAudio={playback.scanning}
        externalAudioIndex={playback.remuxAudioIndex}
        onSelectExternalAudio={
          companion.connected ? playback.selectCompanionAudio : undefined
        }
        timeOffset={route.mode === "companion-remux" ? route.startOffset : 0}
        onSourceDuration={route.mode === "companion-remux" ? undefined : playback.rememberDuration}
        knownDuration={
          route.mode === "companion-remux"
            ? (playback.duration ?? (resume?.duration ? resume.duration / 1000 : null))
            : null
        }
        onRequestSeek={
          route.mode === "companion-remux" ? playback.seekCompanionStream : undefined
        }
        escalationReason={playback.escalationReason}
        onTryProxy={
          companion.connected && streamUrl
            ? playback.retry
            : undefined
        }
        {audioRisky}
        videoRisky={videoCodec !== null}
        externalUrl={active?.url ?? active?.externalUrl ?? null}
        introStart={segments?.intro?.start ?? null}
        introEnd={segments?.intro?.end ?? null}
        outroStart={segments?.credits?.start ?? null}
        minimized={endOfShow}
        onProgress={progressReporter()}
        onEnded={() => reachedEnd(true)}
        onUnplayable={
          companion.connected || mpv.available ? playback.handleUnplayable : undefined
        }
        onOutro={() => reachedEnd(false)}
        onBack={goBack}
        onSources={openSources}
        onSubtitleAppearance={saveSubtitleAppearance}
        onEpisodes={hasEpisodes ? () => (episodesOpen = true) : undefined}
        onNext={nextVideoId ? goToNext : undefined}
      />
    {/key}

    {#if upNextVisible && context.next}
      {@const upNext = context.next}
      <div
        class="absolute inset-0 z-30 flex flex-col items-center justify-center gap-4 bg-black/85 p-6 text-center backdrop-blur-sm"
      >
        <p
          class="text-xs font-semibold tracking-[0.2em] text-white/60 uppercase"
        >
          {m.watch_up_next()}
        </p>
        {#if upNext.thumbnail}
          <img
            src={upNext.thumbnail}
            alt=""
            class="aspect-video w-56 rounded-lg object-cover ring-1 ring-white/15"
          />
        {/if}
        <p class="max-w-md text-sm font-medium">{upNext.label}</p>
        <div class="flex items-center gap-2">
          <Button size="lg" onclick={goToNext}>
            <PlayIcon data-icon="inline-start" class="fill-current" />
            {upNextCountdown != null && upNextCountdown > 0
              ? m.watch_play_now_countdown({ seconds: upNextCountdown })
              : m.watch_play_next_episode()}
          </Button>
          <Button size="lg" variant="secondary" onclick={cancelUpNext}>
            {m.watch_not_now()}
          </Button>
        </div>
      </div>
    {/if}
  {:else if debrid.waiting}
    <PlaybackLoading
      backdrop={context.background ?? context.poster}
      logo={context.logo}
      title={context.heading}
      label={debrid.downloading
        ? m.watch_debrid_downloading()
        : m.watch_debrid_sending()}
    >
      <p class="max-w-sm text-sm text-white/70">{m.watch_debrid_body()}</p>
      <Button variant="secondary" onclick={openSources}
        >{m.watch_choose_source()}</Button
      >
    </PlaybackLoading>
  {:else if resolving}
    <PlaybackLoading
      backdrop={context.background ?? context.poster}
      logo={context.logo}
      title={context.heading}
      certification={context.certification}
      genres={context.genres}
      label={m.watch_finding_stream()}
    />
  {:else if streamsError}
    <div
      class="relative z-10 flex max-w-md flex-col items-center gap-3 px-6 text-center"
    >
      <TriangleAlertIcon class="size-8 text-destructive" />
      <p class="text-lg font-semibold">{m.watch_addons_unreachable()}</p>
      <p class="text-sm text-white/60">
        {m.watch_stream_error_body()}
      </p>
      <div class="flex flex-wrap items-center justify-center gap-2">
        <Button onclick={retryStreams}>
          <RotateCcwIcon data-icon="inline-start" /> {m.common_try_again()}
        </Button>
        <Button variant="secondary" onclick={openSources}
          >{m.watch_choose_source()}</Button
        >
      </div>
    </div>
  {:else}
    <div
      class="relative z-10 flex max-w-md flex-col items-center gap-4 px-6 text-center"
    >
      <p class="text-lg font-semibold">
        {#if !active}
          {m.watch_no_playable_stream()}
        {:else if playback.preferExternal}
          {m.watch_external_title()}
        {:else if playback.codecBlocked}
          {m.watch_codec_blocked_title()}
        {:else}
          {m.watch_not_web_ready_title()}
        {/if}
      </p>
      <p class="text-sm text-white/60">
        {#if active && playback.preferExternal}
          {m.watch_external_body()}
        {:else if active && playback.codecBlocked}
          {m.watch_codec_blocked_body({ codec: videoCodec ?? "" })}
        {:else if active}
          {m.watch_not_web_ready_body()}
        {:else if officialCta}
          {m.watch_official_available({ title: context.heading })}
        {:else}
          {m.watch_no_stream_plays_here()}
        {/if}
      </p>
      <div class="flex flex-wrap items-center justify-center gap-2">
        {#if route.mode === "blocked" && route.canTryAnyway && active?.url}
          <Button onclick={playback.tryBrowser}>
            <PlayIcon data-icon="inline-start" class="fill-current" />
            {m.player_try_anyway()}
          </Button>
        {/if}
        {#if route.mode === "blocked" && route.companionHelps}
          <Button variant="secondary" href={resolve("settings/server")}>
            <ServerIcon data-icon="inline-start" />
            {m.player_open_streaming_server()}
          </Button>
        {/if}
        {#if officialCta}
          <Button
            href={officialCta.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            <PlayIcon data-icon="inline-start" class="fill-current" />
            {m.watch_on_provider({ provider: officialCta.provider })}
          </Button>
        {/if}
        <Button
          variant={officialCta || playback.preferExternal ? "secondary" : "default"}
          onclick={openSources}
        >
          {m.watch_choose_source()}
        </Button>
        {#if playback.handoff?.kind === "link"}
          <Button
            variant={playback.preferExternal ? "default" : "secondary"}
            href={playback.handoff.href}
          >
            <ExternalLinkIcon data-icon="inline-start" /> {m.common_play_external()}
          </Button>
        {:else if playback.handoff?.kind === "copy"}
          <Button
            variant={playback.preferExternal ? "default" : "secondary"}
            onclick={playback.playExternally}
          >
            <ExternalLinkIcon data-icon="inline-start" /> {m.common_play_external()}
          </Button>
        {/if}
        {#if playback.externalLink}
          <Button variant="ghost" onclick={playback.copyStreamLink}>
            <CopyIcon data-icon="inline-start" />
            {playback.copied ? m.common_copied() : m.common_copy_link()}
          </Button>
        {/if}
      </div>

      {#if providers.stream.length > 1 || providers.rent.length > 0 || providers.buy.length > 0}
        <div class="dark mt-2 w-full text-left">
          <WatchProvidersList {providers} heading={null} />
        </div>
      {/if}
    </div>
  {/if}

  {#if episodesOpen && hasEpisodes}
    <PlayerEpisodesPanel
      episodes={context.episodes}
      currentVideoId={context.videoId}
      progress={episodeProgress}
      onClose={() => (episodesOpen = false)}
      onSelect={playVideo}
    />
  {/if}
</div>

<style>
  /* The player covers the page: the page underneath must not scroll or show a
     scrollbar beside it. */
  :global(html:has([data-player])) {
    overflow: hidden;
  }
</style>

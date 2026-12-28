<script lang="ts">
	import CheckIcon from "@lucide/svelte/icons/check";
	import CopyIcon from "@lucide/svelte/icons/copy";
	import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
	import LayersIcon from "@lucide/svelte/icons/layers";
	import ServerIcon from "@lucide/svelte/icons/server";
	import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
	import { Button } from "#lib/components/ui/button/index.js";
	import { m } from "#lib/i18n/index.js";
	import { externalPlayerHandoff } from "#lib/player/external-player.js";
	import { theme } from "#lib/settings/theme.svelte.js";
	import { browser } from "$app/env";
	import { resolve } from "$app/paths";

	let {
		message,
		escalationReason = null,
		externalUrl = null,
		onTryProxy,
		onSources,
		onBack,
	}: {
		message: string;
		/** Optional detailed reason explaining why browser-only playback failed. */
		escalationReason?: string | null;
		/** Direct stream URL for the external-player handoff. */
		externalUrl?: string | null;
		/** Optional retry through the companion server proxy. */
		onTryProxy?: () => void;
		onSources?: () => void;
		onBack?: () => void;
	} = $props();

	// A deep link where the OS has one (mobile), otherwise copying the URL —
	// desktop registers no player scheme.
	const handoff = $derived(
		browser
			? externalPlayerHandoff(
					{ url: externalUrl },
					navigator.userAgent,
					theme.current.externalPlayer,
				)
			: null,
	);

	async function playExternally() {
		if (handoff?.kind !== "copy") {
			return;
		}
		await copyExternal();
	}

	let linkCopied = $state(false);
	async function copyExternal() {
		if (!externalUrl) {
			return;
		}
		try {
			await navigator.clipboard.writeText(externalUrl);
			linkCopied = true;
			setTimeout(() => {
				linkCopied = false;
			}, 2000);
		} catch {
			// clipboard blocked : the deep link (where there is one) still is
		}
	}
</script>

<div
  class="absolute inset-0 z-40 flex flex-col items-center justify-center gap-3 bg-black/95 px-6 text-center text-white"
>
  <TriangleAlertIcon class="size-8 text-destructive" />
  <h2 class="text-lg font-semibold">{m.player_cant_play()}</h2>
  <p class="max-h-[35vh] max-w-lg overflow-auto break-words text-sm text-white/70">{message}</p>
  {#if escalationReason && !onTryProxy}
    <p class="max-w-md rounded-lg bg-white/10 px-3 py-2 text-xs text-white/80">
      {escalationReason}
    </p>
  {/if}
  <div class="mt-1 flex flex-wrap items-center justify-center gap-2">
    {#if onTryProxy}
      <Button onclick={onTryProxy}>
        <ServerIcon data-icon="inline-start" /> {m.player_try_companion_proxy()}
      </Button>
    {/if}
    {#if onSources}
      <Button variant={onTryProxy ? "secondary" : "default"} onclick={onSources}>
        <LayersIcon data-icon="inline-start" /> {m.player_choose_another_source()}
      </Button>
    {/if}
    <Button variant="secondary" href={resolve("settings/server")}>
      <ServerIcon data-icon="inline-start" /> {m.player_open_streaming_server()}
    </Button>
    {#if externalUrl}
      {#if handoff?.kind === "link"}
        <Button variant="secondary" href={handoff.href}>
          <ExternalLinkIcon data-icon="inline-start" /> {m.common_play_external()}
        </Button>
      {:else if handoff?.kind === "copy"}
        <Button variant="secondary" onclick={playExternally}>
          <ExternalLinkIcon data-icon="inline-start" /> {m.common_play_external()}
        </Button>
      {/if}
      <Button variant="ghost" onclick={copyExternal}>
        {#if linkCopied}
          <CheckIcon data-icon="inline-start" /> {m.common_copied()}
        {:else}
          <CopyIcon data-icon="inline-start" /> {m.common_copy_link()}
        {/if}
      </Button>
    {/if}
    {#if onBack}
      <Button variant="secondary" onclick={onBack}>{m.common_back()}</Button>
    {/if}
  </div>
</div>

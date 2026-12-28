<script lang="ts">
	import CheckIcon from "@lucide/svelte/icons/check";
	import CopyIcon from "@lucide/svelte/icons/copy";
	import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
	import LoaderIcon from "@lucide/svelte/icons/loader-circle";
	import PowerOffIcon from "@lucide/svelte/icons/power-off";
	import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
	import ServerIcon from "@lucide/svelte/icons/server";
	import ShieldAlertIcon from "@lucide/svelte/icons/shield-alert";
	import SmartphoneIcon from "@lucide/svelte/icons/smartphone";
	import TerminalIcon from "@lucide/svelte/icons/terminal";
	import UnplugIcon from "@lucide/svelte/icons/unplug";
	import { onMount } from "svelte";
	import { toast } from "svelte-sonner";
	import {
		DEFAULT_COMPANION_URL,
		defaultCompanionUrlForPage,
		isLoopbackCompanionUrl,
		isMixedContentCompanion,
		parsePairUrl,
		requestPairLink,
	} from "#lib/companion/client.js";
	import { companion } from "#lib/companion/config.svelte.js";
	import * as Alert from "#lib/components/ui/alert/index.js";
	import { Badge } from "#lib/components/ui/badge/index.js";
	import { Button } from "#lib/components/ui/button/index.js";
	import * as Dialog from "#lib/components/ui/dialog/index.js";
	import { Input } from "#lib/components/ui/input/index.js";
	import { Switch } from "#lib/components/ui/switch/index.js";
	import * as Tabs from "#lib/components/ui/tabs/index.js";
	import { pageTitle } from "#lib/core/title.svelte.js";
	import { m } from "#lib/i18n/index.js";
	import SettingsGroup from "#lib/settings/components/settings-group.svelte";
	import SettingsRow from "#lib/settings/components/settings-row.svelte";
	import { browser } from "$app/env";
	import { replaceState } from "$app/navigation";
	import { page } from "$app/state";

	pageTitle.set(m.settings_section_server());

	let urlInput = $state(companion.url);
	let tokenInput = $state(companion.token);
	let killDialogOpen = $state(false);
	let killing = $state(false);
	let copiedKey = $state<string | null>(null);
	let osTab = $state<"macos" | "linux" | "windows">("macos");

	const suggestedLanUrl = $derived(
		browser
			? defaultCompanionUrlForPage(window.location.href)
			: DEFAULT_COMPANION_URL,
	);
	const showLanSwitchHint = $derived(
		browser &&
			isLoopbackCompanionUrl(urlInput) &&
			!isLoopbackCompanionUrl(suggestedLanUrl),
	);
	async function copyInvitation() {
		try {
			const link = await requestPairLink(companion.config);
			await copyText("pair-link", link);
		} catch {
			toast.error(
				m.settings_server_unreachable_toast({ error: m.common_try_again() }),
			);
		}
	}

	onMount(() => {
		const params = new URLSearchParams(window.location.search);
		const token = new URLSearchParams(window.location.hash.slice(1)).get(
			"token",
		);
		if (token) {
			params.set("token", token);
		}
		if (!(params.has("companion") && params.has("token"))) {
			return;
		}
		void companion.applyPairParams(params).then((result) => {
			urlInput = companion.url;
			tokenInput = companion.token;
			// Clean the pairing token out of the address bar & browser history.
			try {
				replaceState(window.location.pathname, page.state);
			} catch {
				// Ignore if router isn't ready yet.
			}
			if (!result) {
				return;
			}
			if (result.ok) {
				toast.success(
					m.settings_server_connected_toast({
						os: osLabel(result.health.os),
						ms: result.latencyMs,
					}),
				);
			} else {
				toast.error(
					m.settings_server_unreachable_toast({ error: result.error }),
				);
			}
		});
	});

	const mixedContent = $derived(
		browser && isMixedContentCompanion(urlInput, window.location.protocol),
	);

	const osLabel = (os: string) =>
		os === "macos" ? "macOS" : os === "windows" ? "Windows" : "Linux";

	async function copyText(key: string, value: string) {
		try {
			await navigator.clipboard.writeText(value);
			copiedKey = key;
			toast.success(m.common_copied());
			setTimeout(() => {
				if (copiedKey === key) {
					copiedKey = null;
				}
			}, 1800);
		} catch {
			toast.error(m.watch_copy_failed());
		}
	}

	function saveFields() {
		const pastedPair = parsePairUrl(urlInput);
		if (pastedPair) {
			urlInput = pastedPair.url;
			tokenInput = pastedPair.token;
		}
		companion.updateConnection({
			url: urlInput || suggestedLanUrl,
			token: tokenInput,
		});
	}

	function useSuggestedLanUrl() {
		urlInput = suggestedLanUrl;
		saveFields();
	}

	async function testConnection() {
		saveFields();
		const result = await companion.testConnection();
		tokenInput = companion.token;
		if (result.ok) {
			if (tokenInput.trim() && companion.mode === "browser") {
				companion.setMode("companion");
			}
			toast.success(
				m.settings_server_connected_toast({
					os: osLabel(result.health.os),
					ms: result.latencyMs,
				}),
			);
		} else {
			toast.error(m.settings_server_unreachable_toast({ error: result.error }));
		}
	}

	function toggleCompanionMode(enabled: boolean) {
		saveFields();
		companion.setMode(enabled ? "companion" : "browser");
	}

	function disconnect() {
		companion.disconnect();
		toast.success(m.settings_server_disconnected_toast());
	}

	async function confirmKill() {
		killing = true;
		saveFields();
		try {
			const result = await companion.killServer();
			if (result.ok) {
				killDialogOpen = false;
				toast.success(
					m.settings_server_killed_toast({ count: result.killedJobs }),
				);
			} else {
				toast.error(m.settings_server_kill_failed({ error: result.error }));
			}
		} finally {
			killing = false;
		}
	}

	const setupGuides = {
		macos: {
			install: "brew install ffmpeg",
			start: "~/Desktop/nuvio-web-git/companion/start.sh",
			tunnel: "cloudflared tunnel --url http://localhost:11470",
		},
		linux: {
			install: "sudo apt install ffmpeg",
			altInstall: "sudo dnf install ffmpeg   # or: sudo pacman -S ffmpeg",
			start: "cd /path/to/nuvio-web-git && ./companion/start.sh",
			tunnel: "cloudflared tunnel --url http://localhost:11470",
		},
		windows: {
			install: "winget install Gyan.FFmpeg",
			start: "cd C:\\path\\to\\nuvio-web-git; .\\companion\\start.ps1",
			tunnel: "cloudflared tunnel --url http://localhost:11470",
		},
	};
</script>

{#snippet commandBox(key: string, command: string)}
	<div
		class="flex items-center gap-2 rounded-xl bg-muted/60 px-3 py-2 font-mono text-xs ring-1 ring-border"
	>
		<code class="min-w-0 flex-1 overflow-x-auto whitespace-nowrap">
			{command}
		</code>
		<Button
			type="button"
			variant="ghost"
			size="icon-xs"
			aria-label={m.settings_server_copy_command()}
			onclick={() => copyText(key, command)}
		>
			{#if copiedKey === key}
				<CheckIcon class="size-3.5 text-emerald-500" />
			{:else}
				<CopyIcon class="size-3.5" />
			{/if}
		</Button>
	</div>
{/snippet}

<div class="flex flex-col gap-8">
	<SettingsGroup title={m.settings_server_group_connection()}>
		<SettingsRow
			inline
			label={m.settings_server_mode_label()}
			hint={m.settings_server_mode_hint()}
		>
			<div class="flex items-center gap-3">
				<span class="text-xs font-medium text-muted-foreground">
					{companion.mode === "companion"
						? m.settings_server_mode_companion()
						: m.settings_server_mode_browser()}
				</span>
				<Switch
					checked={companion.mode === "companion"}
					onCheckedChange={toggleCompanionMode}
				/>
			</div>
		</SettingsRow>

		<SettingsRow
			label={m.settings_server_url_label()}
			labelId="companion-url-label"
			hint={m.settings_server_url_hint()}
		>
			<div class="flex flex-col gap-2">
				<Input
					aria-labelledby="companion-url-label"
					placeholder={suggestedLanUrl}
					bind:value={urlInput}
					onblur={saveFields}
					class="font-mono text-sm"
				/>
				{#if showLanSwitchHint}
					<div class="flex flex-wrap items-center gap-2 text-xs text-amber-400">
						<span>{m.settings_server_loopback_hint()}</span>
						<Button
							type="button"
							size="xs"
							variant="secondary"
							onclick={useSuggestedLanUrl}
						>
							{m.settings_server_use_url({ url: suggestedLanUrl })}
						</Button>
					</div>
				{/if}
			</div>
		</SettingsRow>

		<SettingsRow
			label={m.settings_server_token_label()}
			labelId="companion-token-label"
			hint={m.settings_server_token_hint()}
		>
			<Input
				aria-labelledby="companion-token-label"
				type="password"
				autocomplete="off"
				placeholder={m.settings_server_token_placeholder()}
				bind:value={tokenInput}
				onblur={saveFields}
				class="font-mono text-sm"
			/>
		</SettingsRow>

		<SettingsRow label={m.settings_server_status_label()}>
			<div class="flex flex-wrap items-center gap-2">
				{#if companion.status === "checking"}
					<Badge variant="secondary" class="gap-1.5">
						<LoaderIcon class="size-3 animate-spin" />
						{m.settings_server_status_checking()}
					</Badge>
				{:else if companion.status === "online" && companion.health}
					{#if companion.connected}
						<Badge
							variant="default"
							class="gap-1.5 bg-emerald-600 text-white hover:bg-emerald-600"
						>
							<ServerIcon class="size-3" />
							{m.settings_server_status_connected()}
						</Badge>
					{:else if !tokenInput.trim()}
						<Badge
							variant="secondary"
							class="gap-1.5 border-amber-500/40 bg-amber-500/15 text-amber-300"
						>
							<ServerIcon class="size-3" />
							{m.settings_server_status_needs_token()}
						</Badge>
					{:else}
						<Badge
							variant="secondary"
							class="gap-1.5 border-amber-500/40 bg-amber-500/15 text-amber-300"
						>
							<ServerIcon class="size-3" />
							{m.settings_server_status_mode_off()}
						</Badge>
						<Button
							type="button"
							size="xs"
							onclick={() => toggleCompanionMode(true)}
						>
							{m.settings_server_enable_now()}
						</Button>
					{/if}
					<Badge variant="secondary">{osLabel(companion.health.os)}</Badge>
					<Badge variant={companion.health.ffmpeg ? "secondary" : "destructive"}>
						FFmpeg: {companion.health.ffmpeg ? "OK" : "Missing"}
					</Badge>
					<Badge variant={companion.health.ffprobe ? "secondary" : "destructive"}>
						FFprobe: {companion.health.ffprobe ? "OK" : "Missing"}
					</Badge>
					<Badge variant="outline">
						{m.settings_server_active_jobs({
							count: companion.health.activeJobs,
						})}
					</Badge>
					{#if companion.latencyMs !== null}
						<Badge variant="outline">{companion.latencyMs} ms</Badge>
					{/if}
				{:else if companion.status === "offline"}
					<Badge variant="destructive">
						{m.settings_server_status_offline()}
					</Badge>
					{#if companion.lastError}
						<span class="text-xs text-muted-foreground">
							{companion.lastError}
						</span>
					{/if}
				{:else}
					<Badge variant="secondary">
						{m.settings_server_status_idle()}
					</Badge>
				{/if}
			</div>
		</SettingsRow>

		<SettingsRow label={m.settings_server_actions_label()}>
			<div class="flex flex-wrap gap-2">
				<Button
					type="button"
					onclick={testConnection}
					disabled={companion.status === "checking"}
				>
					<RefreshCwIcon
						data-icon="inline-start"
						class={companion.status === "checking" ? "animate-spin" : ""}
					/>
					{m.settings_server_test()}
				</Button>
				<Button
					type="button"
					variant="secondary"
					onclick={disconnect}
					disabled={companion.mode === "browser"}
				>
					<UnplugIcon data-icon="inline-start" />
					{m.settings_server_disconnect()}
				</Button>
				<Button
					type="button"
					variant="destructive"
					onclick={() => (killDialogOpen = true)}
					disabled={!tokenInput.trim()}
				>
					<PowerOffIcon data-icon="inline-start" />
					{m.settings_server_kill()}
				</Button>
				{#if urlInput.trim()}
					<Button
						variant="ghost"
						href={urlInput.trim()}
						target="_blank"
						rel="noopener noreferrer"
					>
						<ExternalLinkIcon data-icon="inline-start" />
						{m.settings_server_open_page()}
					</Button>
				{/if}
			</div>
		</SettingsRow>

		{#if companion.connected}
			<SettingsRow
				label={m.settings_server_pair_link_label()}
				hint={m.settings_server_pair_link_hint()}
			>
				<div class="flex items-center gap-2">
					<SmartphoneIcon class="size-4 shrink-0 text-muted-foreground" />
					<div class="min-w-0 flex-1">
						<Button variant="secondary" onclick={copyInvitation}>
                        {#if copiedKey === "pair-link"}
                            <CheckIcon />{m.common_copied()}
                        {:else}
                            <CopyIcon />{m.common_copy_link()}
                        {/if}
                    </Button>
					</div>
				</div>
			</SettingsRow>
		{/if}
	</SettingsGroup>

	{#if mixedContent}
		<Alert.Root variant="destructive">
			<ShieldAlertIcon class="size-4" />
			<Alert.Title>{m.settings_server_mixed_title()}</Alert.Title>
			<Alert.Description>{m.settings_server_mixed_body()}</Alert.Description>
		</Alert.Root>
	{/if}

	<SettingsGroup title={m.settings_server_group_setup()}>
		<div class="flex flex-col gap-4 p-4">
			<div class="flex items-center gap-2 text-sm text-muted-foreground">
				<TerminalIcon class="size-4 shrink-0" />
				<p>{m.settings_server_setup_intro()}</p>
			</div>

			<Tabs.Root bind:value={osTab}>
				<Tabs.List class="grid w-full max-w-sm grid-cols-3">
					<Tabs.Trigger value="macos">macOS</Tabs.Trigger>
					<Tabs.Trigger value="linux">Linux</Tabs.Trigger>
					<Tabs.Trigger value="windows">Windows</Tabs.Trigger>
				</Tabs.List>

				<Tabs.Content value="macos" class="mt-4 flex flex-col gap-4">
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_ffmpeg()}</p>
						{@render commandBox("mac-ffmpeg", setupGuides.macos.install)}
					</div>
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_start()}</p>
						{@render commandBox("mac-start", setupGuides.macos.start)}
					</div>
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_tunnel()}</p>
						<p class="text-xs text-muted-foreground">
							{m.settings_server_tunnel_hint()}
						</p>
						{@render commandBox("mac-tunnel", setupGuides.macos.tunnel)}
					</div>
					<div class="flex flex-col gap-1">
						<p class="text-sm font-medium">{m.settings_server_step_stop()}</p>
						<p class="text-xs text-muted-foreground">
							{m.settings_server_stop_hint()}
						</p>
					</div>
				</Tabs.Content>

				<Tabs.Content value="linux" class="mt-4 flex flex-col gap-4">
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_ffmpeg()}</p>
						{@render commandBox("lin-ffmpeg", setupGuides.linux.install)}
						{@render commandBox("lin-ffmpeg-alt", setupGuides.linux.altInstall)}
					</div>
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_start()}</p>
						{@render commandBox("lin-start", setupGuides.linux.start)}
					</div>
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_tunnel()}</p>
						<p class="text-xs text-muted-foreground">
							{m.settings_server_tunnel_hint()}
						</p>
						{@render commandBox("lin-tunnel", setupGuides.linux.tunnel)}
					</div>
					<div class="flex flex-col gap-1">
						<p class="text-sm font-medium">{m.settings_server_step_stop()}</p>
						<p class="text-xs text-muted-foreground">
							{m.settings_server_stop_hint()}
						</p>
					</div>
				</Tabs.Content>

				<Tabs.Content value="windows" class="mt-4 flex flex-col gap-4">
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_ffmpeg()}</p>
						{@render commandBox("win-ffmpeg", setupGuides.windows.install)}
					</div>
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_start()}</p>
						{@render commandBox("win-start", setupGuides.windows.start)}
					</div>
					<div class="flex flex-col gap-1.5">
						<p class="text-sm font-medium">{m.settings_server_step_tunnel()}</p>
						<p class="text-xs text-muted-foreground">
							{m.settings_server_tunnel_hint()}
						</p>
						{@render commandBox("win-tunnel", setupGuides.windows.tunnel)}
					</div>
					<div class="flex flex-col gap-1">
						<p class="text-sm font-medium">{m.settings_server_step_stop()}</p>
						<p class="text-xs text-muted-foreground">
							{m.settings_server_stop_hint()}
						</p>
					</div>
				</Tabs.Content>
			</Tabs.Root>
		</div>
	</SettingsGroup>
</div>

<Dialog.Root bind:open={killDialogOpen}>
	<Dialog.Content class="sm:max-w-md">
		<Dialog.Header>
			<Dialog.Title>{m.settings_server_kill_confirm_title()}</Dialog.Title>
			<Dialog.Description>
				{m.settings_server_kill_confirm_body()}
			</Dialog.Description>
		</Dialog.Header>
		<Dialog.Footer>
			<Button
				type="button"
				variant="ghost"
				onclick={() => (killDialogOpen = false)}
			>
				{m.common_cancel()}
			</Button>
			<Button
				type="button"
				variant="destructive"
				disabled={killing}
				onclick={confirmKill}
			>
				{#if killing}
					<LoaderIcon data-icon="inline-start" class="animate-spin" />
				{/if}
				{m.settings_server_kill()}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

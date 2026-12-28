<script lang="ts">
	import PlusIcon from "@lucide/svelte/icons/plus";
	import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
	import SparklesIcon from "@lucide/svelte/icons/sparkles";
	import Trash2Icon from "@lucide/svelte/icons/trash-2";
	import { toast } from "svelte-sonner";
	import { Badge } from "#lib/components/ui/badge/index.js";
	import { Button } from "#lib/components/ui/button/index.js";
	import * as Dialog from "#lib/components/ui/dialog/index.js";
	import { Input } from "#lib/components/ui/input/index.js";
	import { Spinner } from "#lib/components/ui/spinner/index.js";
	import { Switch } from "#lib/components/ui/switch/index.js";
	import { pageTitle } from "#lib/core/title.svelte.js";
	import { m } from "#lib/i18n/index.js";
	import {
		addPluginRepo,
		listPluginRepos,
		refreshPluginRepo,
		removePluginRepo,
		togglePluginProvider,
		togglePluginRepo,
	} from "#lib/plugins/plugins.remote.js";
	import SettingsGroup from "#lib/settings/components/settings-group.svelte";

	pageTitle.set(m.settings_section_plugins());

	const reposQuery = listPluginRepos();
	const repos = $derived(reposQuery.current ?? []);

	let addOpen = $state(false);
	let repoUrl = $state("");
	let adding = $state(false);
	let refreshingUrl = $state<string | null>(null);

	async function handleAdd(event: SubmitEvent) {
		event.preventDefault();
		if (!repoUrl.trim()) {
			return;
		}
		adding = true;
		try {
			const res = await addPluginRepo({ url: repoUrl.trim() });
			if (res.ok) {
				toast.success(m.settings_plugins_added({ name: res.repo.name }));
				repoUrl = "";
				addOpen = false;
			} else {
				toast.error(res.message);
			}
		} finally {
			adding = false;
		}
	}

	async function handleRefresh(url: string) {
		refreshingUrl = url;
		try {
			const res = await refreshPluginRepo({ url });
			if (res.ok) {
				toast.success(m.settings_plugins_refreshed({ name: res.repo.name }));
			} else {
				toast.error(res.message);
			}
		} finally {
			refreshingUrl = null;
		}
	}

	async function handleRemove(url: string, name: string) {
		await removePluginRepo({ url });
		toast.success(m.settings_plugins_removed({ name }));
	}
</script>

<div class="flex flex-col gap-6">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<p class="max-w-xl text-sm text-muted-foreground">
			{m.settings_plugins_local_note()}
		</p>
		<Button type="button" onclick={() => (addOpen = true)}>
			<PlusIcon data-icon="inline-start" />
			{m.settings_plugins_add()}
		</Button>
	</div>

	{#if repos.length === 0}
		<div
			class="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border px-6 py-12 text-center"
		>
			<SparklesIcon class="size-7 text-muted-foreground" />
			<p class="text-sm font-medium">{m.settings_plugins_empty_title()}</p>
			<p class="max-w-sm text-xs text-muted-foreground">
				{m.settings_plugins_empty_body()}
			</p>
		</div>
	{:else}
		{#each repos as repo (repo.url)}
			<SettingsGroup title={repo.name}>
				<div class="flex flex-col gap-4 p-4">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<div class="min-w-0 flex-1">
							<div class="flex flex-wrap items-center gap-2">
								<span class="truncate text-sm font-semibold">{repo.name}</span>
								<Badge variant="secondary">v{repo.version}</Badge>
								<Badge variant="outline">
									{m.settings_plugins_provider_count({
										count: repo.providers.length,
									})}
								</Badge>
							</div>
							{#if repo.description}
								<p class="mt-0.5 text-xs text-muted-foreground">
									{repo.description}
								</p>
							{/if}
							<p class="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
								{repo.url}
							</p>
						</div>
						<div class="flex items-center gap-2">
							<Switch
								checked={repo.enabled}
								onCheckedChange={(enabled) =>
									void togglePluginRepo({ url: repo.url, enabled })}
							/>
							<Button
								type="button"
								variant="secondary"
								size="icon-sm"
								aria-label={m.settings_plugins_refresh()}
								disabled={refreshingUrl === repo.url}
								onclick={() => handleRefresh(repo.url)}
							>
								<RefreshCwIcon
									class={refreshingUrl === repo.url
										? "size-4 animate-spin"
										: "size-4"}
								/>
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={m.common_remove()}
								onclick={() => handleRemove(repo.url, repo.name)}
								class="text-destructive hover:text-destructive"
							>
								<Trash2Icon class="size-4" />
							</Button>
						</div>
					</div>

					<div class="divide-y divide-border rounded-xl ring-1 ring-border">
						{#each repo.providers as provider (provider.id)}
							{@const providerActive =
								repo.enabled &&
								provider.enabled &&
								!repo.disabledProviders.includes(provider.id)}
							<div class="flex items-center justify-between gap-3 px-3 py-2.5">
								<div class="min-w-0 flex-1">
									<div class="flex flex-wrap items-center gap-1.5">
										<span class="truncate text-sm font-medium">
											{provider.name}
										</span>
										{#each provider.supportedTypes as mediaType (mediaType)}
											<Badge variant="outline" class="text-[10px]">
												{mediaType}
											</Badge>
										{/each}
									</div>
									{#if provider.description}
										<p class="truncate text-xs text-muted-foreground">
											{provider.description}
										</p>
									{/if}
								</div>
								<Switch
									checked={providerActive}
									disabled={!repo.enabled}
									onCheckedChange={(enabled) =>
										void togglePluginProvider({
											url: repo.url,
											providerId: provider.id,
											enabled,
										})}
								/>
							</div>
						{/each}
					</div>
				</div>
			</SettingsGroup>
		{/each}
	{/if}
</div>

<Dialog.Root bind:open={addOpen}>
	<Dialog.Content class="sm:max-w-md">
		<Dialog.Header>
			<Dialog.Title>{m.settings_plugins_add()}</Dialog.Title>
			<Dialog.Description>{m.settings_plugins_add_desc()}</Dialog.Description>
		</Dialog.Header>
		<form onsubmit={handleAdd} class="flex flex-col gap-4">
			<Input
				type="url"
				required
				placeholder="https://example.com/manifest.json"
				bind:value={repoUrl}
				class="font-mono text-sm"
			/>
			<Dialog.Footer>
				<Button
					type="button"
					variant="ghost"
					onclick={() => (addOpen = false)}
				>
					{m.common_cancel()}
				</Button>
				<Button type="submit" disabled={adding}>
					{#if adding}
						<Spinner data-icon="inline-start" />
					{/if}
					{m.common_add()}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>

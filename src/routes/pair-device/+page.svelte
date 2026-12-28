<script lang="ts">
	import { onMount } from "svelte";
	import { companion } from "#lib/companion/config.svelte.js";
	import { m } from "#lib/i18n/index.js";
	import { replaceState } from "$app/navigation";
	import { resolve } from "$app/paths";
	import { page } from "$app/state";

	let failed = $state(false);
	async function connect() {
		const params = new URLSearchParams(location.hash.slice(1));
		replaceState(location.pathname, page.state);
		const code = params.get("code") ?? "";
		const port = params.get("port") ?? "";
		if (!(/^[a-f0-9]{32}$/.test(code) && /^\d{1,5}$/.test(port))) {
			throw new Error("Pairing failed");
		}
		const url = new URL(location.origin);
		url.port = port;
		const response = await fetch(new URL("/pair", url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code }),
			signal: AbortSignal.timeout(8000),
		});
		if (!response.ok) {
			throw new Error("Pairing failed");
		}
		const { token } = await response.json();
		if (typeof token !== "string" || !token) {
			throw new Error("Pairing failed");
		}
		const result = await companion.applyPairParams(
			new URLSearchParams({ companion: url.origin, token }),
		);
		if (!result?.ok) {
			throw new Error("Pairing failed");
		}
		location.replace(resolve("settings/server"));
	}
	onMount(() => {
		void connect().catch(() => {
			failed = true;
		});
	});
</script>
<main class="grid min-h-screen place-content-center p-6 text-center">
{#if failed}<p>Pairing failed. Copy a fresh link from your Mac and open it on the same Wi-Fi.</p>{:else}<p>{m.common_loading()}</p>{/if}
</main>

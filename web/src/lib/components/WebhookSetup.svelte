<script lang="ts">
	import { onMount } from 'svelte';
	import ReviewDialog from './ReviewDialog.svelte';
	import sdk from '#lib/sdk/index.js';
	import type { WebhookSettings } from '#lib/sdk/repository.js';

	let {
		projectId,
		projectName,
		provider
	}: { projectId: string; projectName: string; provider: 'github' | 'gitea' } = $props();
	const uid = $props.id();
	let providerName = $derived(provider === 'github' ? 'GitHub' : 'Gitea');
	let settings = $state.raw<WebhookSettings | null>(null);
	let url = $derived(settings ? new URL(settings.url, window.location.origin).href : '');
	let loading = $state(true);
	let failed = $state(false);
	let busy = $state(false);
	let reviewing = $state(false);
	let actionError = $state('');
	let secret = $state('');
	let revealed = $state(false);
	let feedback = $state('');
	let retryVersion = 0;
	let copyVersion = 0;
	let disposed = false;

	function receive(value: WebhookSettings | null) {
		retryVersion++;
		loading = false;
		failed = !value;
		if (value) settings = value;
	}

	async function retry() {
		const version = ++retryVersion;
		loading = true;
		try {
			const outcome = await sdk.webhooks.settings(projectId, provider);
			if (version === retryVersion) receive(outcome.data);
		} catch {
			if (version === retryVersion) receive(null);
		}
	}

	function dismiss() {
		secret = '';
		revealed = false;
		copyVersion++;
		feedback = '';
	}

	async function rotate() {
		if (!reviewing || !settings || busy || loading || failed || disposed) return;
		reviewing = false;
		busy = true;
		actionError = '';
		dismiss();
		try {
			const { data } = await sdk.webhooks.rotate(projectId, provider);
			if (disposed) return;
			receive({ configured: true, url: data.url });
			secret = data.secret;
		} catch {
			actionError = 'Could not get a new webhook secret. Check the settings and try again.';
			if (!disposed) void retry();
		} finally {
			busy = false;
		}
	}

	async function copy(value: string, label: string) {
		const version = ++copyVersion;
		feedback = '';
		try {
			await navigator.clipboard.writeText(value);
			if (version === copyVersion) feedback = `${label} copied`;
		} catch {
			if (version === copyVersion) feedback = 'Copy was unavailable';
		}
	}

	onMount(() => {
		const id = projectId;
		const dispose = sdk.resources.subscribe({
			identity: { kind: 'webhook_settings', projectId: id },
			read: async () => {
				const [github, gitea] = await Promise.allSettled([
					sdk.webhooks.settings(id, 'github').then((outcome) => outcome.data),
					sdk.webhooks.settings(id, 'gitea').then((outcome) => outcome.data)
				]);
				return { github, gitea };
			},
			onValue: (results, cause) => {
				const result = results?.[provider];
				receive(!cause && result?.status === 'fulfilled' ? result.value : null);
			}
		});
		return () => {
			disposed = true;
			retryVersion++;
			dispose();
			dismiss();
		};
	});
</script>

<section aria-labelledby={uid}>
	<header class="flex flex-wrap items-center justify-between gap-2">
		<h2 id={uid}>{providerName} webhook</h2>
		{#if settings && !failed}
			<span class={{ configured: settings.configured }}>
				{settings.configured ? 'Configured' : 'Not configured'}
			</span>
		{/if}
	</header>
	{#if loading}
		<p role="status">Loading webhook settings…</p>
	{:else if failed}
		<p role="alert">Could not load {providerName} webhook settings.</p>
		<button onclick={retry}>Retry loading settings</button>
	{/if}
	{#if settings}
		<div>
			<h3>Payload URL</h3>
			<div
				class="mt-1 flex flex-wrap items-center gap-2 rounded-(--control-radius) bg-(--faint) p-2"
			>
				<code class="min-w-0 flex-1 select-all">{url}</code>
				<button onclick={() => copy(url, 'URL')}>Copy URL</button>
			</div>
		</div>
		<dl class="grid grid-cols-[1fr_auto] gap-2">
			<dt>Content type</dt>
			<dd><code>application/json</code></dd>
			<dt>Events</dt>
			<dd>Push only</dd>
		</dl>
		{#if actionError}<p role="alert">{actionError}</p>{/if}
		{#if secret}
			<div class="grid gap-3 rounded-(--control-radius) bg-(--gold) p-3">
				<h3>Webhook secret</h3>
				<p class="text-(--warn)">
					Save this secret in {providerName} now. You can’t retrieve it after selecting Done, leaving
					settings or refreshing.
				</p>
				<code class="select-all">{revealed ? secret : '••••••••••••'}</code>
				<div class="flex flex-wrap gap-2">
					<button onclick={() => (revealed = !revealed)}>
						{revealed ? 'Hide secret' : 'Reveal secret'}
					</button>
					<button onclick={() => copy(secret, 'Secret')}>Copy secret</button>
					<button class="primary" onclick={dismiss}>Done</button>
				</div>
			</div>
		{:else}
			<button
				class={{ primary: !settings.configured }}
				onclick={() => (reviewing = true)}
				disabled={busy || loading || failed}
			>
				{busy ? 'Creating secret…' : settings.configured ? 'Rotate secret' : 'Set up webhook'}
			</button>
			{#if reviewing}
				<ReviewDialog
					title={`${settings.configured ? 'Rotate' : 'Create'} the ${providerName} webhook secret for “${projectName}”?`}
					confirmLabel={settings.configured ? 'Rotate secret' : 'Create secret'}
					disabled={busy || loading || failed}
					oncancel={() => (reviewing = false)}
					onconfirm={rotate}
				>
					<p class="rounded-(--control-radius) bg-(--gold) p-3 text-(--warn)">
						This page may be out of date. Continuing immediately invalidates any existing secret,
						including one created in another tab.
					</p>
					<p>Update the webhook in {providerName} with the new secret to receive deliveries.</p>
					{#if failed}<p role="alert">Could not load settings. Cancel and retry.</p>{/if}
				</ReviewDialog>
			{/if}
		{/if}
	{/if}
	{#if feedback}<p role="status">{feedback}</p>{/if}
</section>

<style>
	section {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 16px;
		font-size: 14px;
	}
	h3 {
		font-weight: 600;
	}
	span,
	dt {
		color: var(--muted);
	}
	span {
		background: var(--faint);
		border-radius: 99px;
		padding: 4px 10px;
		font-size: 12px;
		font-weight: 600;
	}
	.configured {
		background: var(--soft);
		color: var(--accent);
	}
	[role='alert'] {
		color: var(--err);
	}
	button {
		width: fit-content;
		min-height: 40px;
		padding-inline: 12px;
		border-radius: var(--control-radius);
		border: 1px solid var(--line);
		background: var(--paper);
		font-weight: 500;
	}
	button:hover:enabled {
		border-color: var(--accent);
	}
	button:disabled {
		opacity: 0.6;
	}
	.primary {
		background: var(--primary);
		color: white;
	}
</style>

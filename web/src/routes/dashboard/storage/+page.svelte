<script lang="ts">
	import { formatBytes } from '#lib/format-bytes.js';
	import { modalAttachment } from '#lib/modal.js';
	import { sdk, serverErrorCode } from '#lib/sdk/index.js';
	import type { Project } from '#lib/sdk/projects.js';
	import { onMount, tick } from 'svelte';

	let projects = $state.raw<Project[]>();
	let selected = $state.raw<Project>();
	let busy = $state(false);
	let measuring = $state(true);
	let failed = $state(false);
	let recovery = $state(false);
	let error = $state('');
	let notice = $state('');
	const modal = modalAttachment(close, () => busy);
	const git = $derived(projects?.reduce((sum, p) => sum + p.gitCacheBytes, 0) ?? 0);
	const lfs = $derived(projects?.reduce((sum, p) => sum + p.lfsCacheBytes, 0) ?? 0);
	const total = $derived(git + lfs);

	function size(bytes: number) {
		return bytes < 1024 ? `${bytes} B` : formatBytes(bytes);
	}

	function usage(project: Project) {
		return project.gitCacheBytes + project.lfsCacheBytes;
	}

	onMount(() =>
		sdk.resources.subscribe({
			identity: { kind: 'projects' },
			read: () => sdk.projects.list().then((result) => result.data),
			onValue: (value, cause) => {
				measuring = false;
				failed = !!cause;
				if (serverErrorCode(cause) === 'project.cache_recovery_required') recovery = true;
				if (value) projects = [...value].sort((a, b) => usage(b) - usage(a));
			}
		})
	);

	function close() {
		selected = undefined;
	}

	async function clearCache() {
		if (!selected || busy || recovery || failed || measuring) return;
		const project = selected;
		busy = true;
		error = '';
		notice = '';
		// The SDK invalidates the projects subscription on every clear attempt.
		measuring = true;
		try {
			await sdk.projects.clearCache(project.id);
			notice = `Cleared Git and Git LFS caches for ${project.name}.`;
		} catch (cause) {
			const code = serverErrorCode(cause);
			if (code === 'project.cache_recovery_required') recovery = true;
			else if (code === 'service.unavailable' || code === 'request.rate_limited')
				error = `Could not clear the cache for ${project.name}. Try again shortly.`;
			else
				error = `Could not confirm whether the cache for ${project.name} was cleared. Check the refreshed sizes before trying again.`;
		} finally {
			busy = false;
			close();
			await tick();
			document.getElementById('storage-result')?.focus();
		}
	}
</script>

<svelte:head><title>Storage · Deploy Manager</title></svelte:head>

{#snippet meter(g: number, l: number)}
	<div class="meter" aria-hidden="true">
		{#if total}
			<span style:width={`${(100 * g) / total}%`}></span>
			<span style:width={`${(100 * l) / total}%`}></span>
		{/if}
	</div>
{/snippet}

<main>
	<h1>Storage</h1>
	<div id="storage-result" tabindex="-1">
		{#if notice}<p role="status">{notice}</p>{/if}
		{#if recovery}
			<p role="alert">
				Repository cache recovery is required. Ask an administrator to restart Deploy Manager to
				complete recovery, then reload this page. Do not clear caches again before recovery.
			</p>
		{:else}
			{#if error}<p role="alert">{error}</p>{/if}
			{#if measuring}
				<p role="status">{busy ? 'Clearing cache…' : 'Measuring cache sizes…'}</p>
			{:else if failed}
				<p role="alert">
					Could not load cache sizes.
					<button
						onclick={() => {
							measuring = true;
							sdk.resources.refresh({ kind: 'projects' });
						}}>Refresh sizes</button
					>
				</p>
			{/if}
		{/if}
	</div>

	{#if projects}
		{#if failed || recovery || measuring}<p>Showing last measured sizes.</p>{/if}
		<section class="summary" aria-labelledby="total">
			<h2 id="total">{size(total)} in caches</h2>
			<div class="legend">
				<span>Git · {size(git)}</span>
				<span>Git LFS · {size(lfs)}</span>
			</div>
			{@render meter(git, lfs)}
		</section>
		<section aria-labelledby="by-project">
			<h2 id="by-project">By project</h2>
			{#if projects.length}
				<ul>
					{#each projects as project (project.id)}
						<li>
							<div>
								<a href="/dashboard/projects/{encodeURIComponent(project.id)}">{project.name}</a>
								<p class="mono">
									Git {size(project.gitCacheBytes)} · LFS {size(project.lfsCacheBytes)}
								</p>
								{#if project.warning}<p class="warning">{project.warning}</p>{/if}
							</div>
							{@render meter(project.gitCacheBytes, project.lfsCacheBytes)}
							<strong>{size(usage(project))}</strong>
							<button
								disabled={busy || failed || recovery || measuring || !usage(project)}
								onclick={() => (selected = project)}>Clear cache…</button
							>
						</li>
					{/each}
				</ul>
			{:else}
				<p class="empty">No projects yet. <a href="/dashboard/projects">View projects</a></p>
			{/if}
		</section>
	{/if}
</main>

{#if selected}
	<dialog {@attach modal} aria-labelledby="confirm" aria-describedby="warning">
		<h2 id="confirm">Clear cache for {selected.name}?</h2>
		<p id="warning">
			This clears both Git and Git LFS caches without immediately fetching them again. Live files
			stay in place. Unreachable commits and LFS payloads no longer available from the server may be
			lost permanently, preventing redeploys or rollbacks that need them.
		</p>
		{#if recovery || failed}<p role="alert">
				Cache sizes unavailable. Cancel to check storage.
			</p>{/if}
		<div class="actions">
			<button
				disabled={busy}
				onclick={(event) => {
					event.currentTarget.closest('dialog')?.close();
					close();
				}}>Cancel</button
			>
			<button disabled={busy || recovery || failed || measuring} onclick={clearCache}>
				{busy ? 'Clearing…' : 'Clear cache'}
			</button>
		</div>
	</dialog>
{/if}

<style>
	section,
	dialog {
		background: var(--paper);
		border: 1px solid var(--line);
		border-radius: var(--card-radius);
		box-shadow: var(--shadow);
	}
	section,
	#storage-result:not(:empty) {
		margin-block: 20px;
	}
	.summary,
	#by-project,
	.empty,
	dialog,
	li {
		padding: 20px;
	}
	.legend,
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 12px;
	}
	.legend,
	#warning {
		margin-block: 16px;
	}
	.legend span::before {
		content: '';
		display: inline-block;
		width: 10px;
		height: 10px;
		margin-right: 6px;
		border-radius: 50%;
	}
	.meter {
		display: flex;
		height: 10px;
		border-radius: 10px;
		overflow: hidden;
		background: var(--faint);
	}
	.meter span:first-child,
	.legend span:first-child::before {
		background: var(--accent);
	}
	.meter span:last-child,
	.legend span:last-child::before {
		background: var(--bar);
	}
	li {
		display: grid;
		grid-template-columns: 1fr 1fr 100px auto;
		align-items: center;
		gap: 16px;
		border-top: 1px solid var(--line);
	}
	strong {
		text-align: right;
	}
	a {
		font-weight: 700;
		color: var(--accent);
	}
	a:hover {
		text-decoration: underline;
	}
	.mono {
		color: var(--muted);
	}
	.warning {
		color: var(--warn);
	}
	button {
		border: 1px solid var(--line);
		border-radius: var(--control-radius);
		padding: 9px 14px;
		color: var(--fg);
	}
	button:hover:enabled {
		background: var(--faint);
	}
	button:disabled {
		opacity: 0.55;
	}
	[role='alert'],
	.actions button:last-child {
		color: var(--err);
		background: var(--rose);
	}
	[role='alert'] {
		padding: 12px;
		border-radius: var(--control-radius);
	}
	dialog {
		margin: auto;
		width: min(480px, 92%);
	}
	dialog::backdrop {
		background: #09181280;
	}
	.actions {
		margin-top: 16px;
		justify-content: end;
	}
	@media (max-width: 720px) {
		li {
			grid-template-columns: 1fr auto;
			gap: 10px;
		}
		li > div {
			grid-column: 1 / -1;
		}
		strong {
			text-align: left;
		}
	}
</style>

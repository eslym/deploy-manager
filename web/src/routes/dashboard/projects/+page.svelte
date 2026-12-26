<script lang="ts">
	import { sdk, serverErrorCode } from '#lib/sdk/index.js';
	import { formatBytes } from '#lib/format-bytes.js';
	import { parseRepositoryUrl } from '#lib/repository-url.js';
	import { onMount } from 'svelte';
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { tick } from 'svelte';
	import { modalAttachment } from '#lib/modal.js';
	import { FolderGit2, LayoutGrid, List, Plus, Search } from '@lucide/svelte';
	import type { Deployment } from '#lib/sdk/deployments.js';
	type Project = {
		id: string;
		name: string;
		url: string;
		keyId?: string;
		lastFetched: string | null;
		gitCacheBytes: number;
		lfsCacheBytes: number;
		warning?: string;
	};
	type RepositoryKey = {
		id: string;
		name: string;
		algorithm: string;
		bits: number;
		fingerprint: string;
		publicKey: string;
		createdAt: string;
	};
	type SshHost = {
		host: string;
		port: number;
		fingerprint: string;
		warning?: string;
		trusted: boolean;
	};
	let projects = $state<Project[]>([]);
	let projectsLoaded = $state(false);
	let repositoryKeys = $state<RepositoryKey[]>([]);
	let name = $state('');
	let url = $state('');
	let keyId = $state('');
	let error = $state('');
	let projectsReadError = $state('');
	let keysReadError = $state('');
	let busy = $state(false);
	let selectedKeyId = $derived(page.url.searchParams.get('keyId') ?? '');
	let selectedKey = $derived(repositoryKeys.find((key) => key.id === selectedKeyId));
	let deployments = $state.raw<Deployment[] | null>(null);
	let deploymentError = $state('');
	let query = $state('');
	let status = $state('All statuses');
	let order = $state('Last updated');
	let list = $state(false);
	let term = $derived(query.trim().toLowerCase());
	let filtered = $derived(!!term || status !== 'All statuses');

	function shortcut(event: KeyboardEvent) {
		if (
			event.key !== '/' ||
			event.defaultPrevented ||
			event.isComposing ||
			event.ctrlKey ||
			event.metaKey ||
			event.altKey
		)
			return;
		if (
			event.target instanceof HTMLElement &&
			(event.target.isContentEditable ||
				event.target.closest('input, textarea, select, dialog, [role="textbox"]'))
		)
			return;
		event.preventDefault();
		document.getElementById('project-search')?.focus();
	}

	function clearFilters() {
		query = '';
		status = 'All statuses';
		document.getElementById('project-search')?.focus();
	}

	function failed(item: Deployment) {
		return ['failed', 'deletion_failed', 'recovery_required'].includes(item.status);
	}

	function matchesStatus(item: Deployment) {
		switch (status) {
			case 'Live':
				return !!item.liveCommit;
			case 'Failed':
				return failed(item);
			case 'Paused':
				return item.automationPaused;
			default:
				return true;
		}
	}

	let grouped = $derived(Map.groupBy(deployments ?? [], (item) => item.projectId));
	let visibleProjects = $derived.by(() => {
		const matches = (text: string) => text.toLowerCase().includes(term);
		return projects
			.flatMap((project) => {
				const all = grouped.get(project.id) ?? [];
				const repositoryMatches = matches(project.name) || matches(project.url);
				const destinations = all.filter(
					(item) =>
						matchesStatus(item) &&
						(repositoryMatches || matches(item.name) || matches(item.targetName || item.commit))
				);
				if (!destinations.length && (!repositoryMatches || status !== 'All statuses')) return [];
				const updated = all.reduce(
					(time, item) => Math.max(time, Date.parse(item.updatedAt)),
					Date.parse(project.lastFetched ?? '') || 0
				);
				return [{ project, destinations, updated }];
			})
			.sort((a, b) => {
				const byTime =
					order === 'Name'
						? 0
						: order === 'Oldest first'
							? a.updated - b.updated
							: b.updated - a.updated;
				return (
					byTime ||
					a.project.name.localeCompare(b.project.name) ||
					a.project.id.localeCompare(b.project.id)
				);
			});
	});
	let pendingCreate = $state<{ name: string; url: string; keyId: string } | null>(null);
	let observedHost = $state<SshHost | null>(null);
	let approvalError = $state('');
	let approvalSubmitter: HTMLElement | undefined;
	function restoreApprovalFocus() {
		const submitter = approvalSubmitter;
		approvalSubmitter = undefined;
		void tick().then(() => {
			if (submitter?.isConnected) submitter.focus();
			else document.getElementById('add-repository-button')?.focus();
		});
	}
	function cancelHostApprovalDialog() {
		if (busy) return;
		cancelHostApproval();
		restoreApprovalFocus();
	}
	const hostApprovalModal = modalAttachment(cancelHostApprovalDialog, () => busy);
	async function findObservedHost(repositoryUrl: string) {
		const address = parseRepositoryUrl(repositoryUrl);
		if (address.kind !== 'ssh' || !address.host || address.port === null) return null;
		const hosts: SshHost[] = (await sdk.sshHosts.list()).data;
		return (
			hosts.find(
				(host) =>
					host.warning && host.host.toLowerCase() === address.host && host.port === address.port
			) ?? null
		);
	}
	async function createProject(event: SubmitEvent) {
		event.preventDefault();
		if (busy) return;
		approvalSubmitter = event.submitter instanceof HTMLElement ? event.submitter : undefined;
		busy = true;
		error = '';
		const origin = parseRepositoryUrl(url);
		const createValues = { name, url, keyId: origin.kind === 'ssh' ? keyId : '' };
		try {
			const created: Project = (await sdk.projects.create(createValues)).data;
			await goto(`/dashboard/projects/${encodeURIComponent(created.id)}`);
		} catch (cause) {
			if (origin.kind === 'ssh' && serverErrorCode(cause) === 'ssh_host.approval_required') {
				error =
					'Host key not approved. Verify the fingerprint in SSH host warnings independently before approving it.';
			}
			if (origin.kind === 'ssh') {
				try {
					const observed = await findObservedHost(url);
					if (observed) {
						pendingCreate = createValues;
						observedHost = observed;
						error = '';
						return;
					}
				} catch {
					// Preserve the original create error if host details cannot be loaded.
				}
			}
			error = cause instanceof Error ? cause.message : 'Could not add repository.';
		} finally {
			busy = false;
		}
	}
	async function approveObservedHost() {
		if (!observedHost || !pendingCreate || busy) return;
		const createSnapshot = pendingCreate;
		busy = true;
		approvalError = '';
		try {
			try {
				await sdk.sshHosts.approve({
					host: observedHost.host,
					port: observedHost.port,
					fingerprint: observedHost.fingerprint,
					confirm: true
				});
			} catch (cause) {
				approvalError = cause instanceof Error ? cause.message : 'Could not approve this host key.';
				try {
					const refreshed = await findObservedHost(createSnapshot.url);
					if (refreshed) {
						observedHost = refreshed;
					} else {
						observedHost = null;
						approvalError =
							'The host warning is no longer available, so this fingerprint cannot be approved. Your repository details are still filled in; review the current SSH host warnings before trying again.';
						error = approvalError;
						pendingCreate = null;
					}
				} catch {
					observedHost = null;
					approvalError =
						'Could not refresh SSH host warnings, so this fingerprint cannot be approved. Your repository details are still filled in; refresh the warnings before trying again.';
					error = approvalError;
					pendingCreate = null;
				}
				return;
			}

			// Approval succeeded. A later repository-creation failure is not an
			// approval failure and must not be replaced by a stale-warning message.
			pendingCreate = null;
			observedHost = null;
			approvalError = '';
			try {
				const created: Project = (await sdk.projects.create(createSnapshot)).data;
				await goto(`/dashboard/projects/${encodeURIComponent(created.id)}`);
			} catch (cause) {
				if (serverErrorCode(cause) === 'ssh_host.approval_required') {
					try {
						const refreshed = await findObservedHost(createSnapshot.url);
						if (refreshed) {
							pendingCreate = createSnapshot;
							observedHost = refreshed;
							return;
						}
					} catch {
						// Show the original repository error if the warning cannot be loaded.
					}
				}
				error = cause instanceof Error ? cause.message : 'Could not add repository.';
				restoreApprovalFocus();
			}
		} finally {
			busy = false;
		}
	}
	function cancelHostApproval() {
		pendingCreate = null;
		observedHost = null;
		approvalError = '';
	}
	let disposeProjects: (() => void) | undefined;
	let projectsRequestIdentity = 0;
	afterNavigate(() => {
		disposeProjects?.();
		const requestIdentity = ++projectsRequestIdentity;
		const filterKeyId = page.url.searchParams.get('keyId') || undefined;
		projectsLoaded = false;
		projectsReadError = '';
		disposeProjects = sdk.resources.subscribe({
			identity: { kind: 'projects', keyId: filterKeyId },
			read: () => sdk.projects.list({ keyId: filterKeyId }).then((result) => result.data),
			onValue: (items, cause) => {
				if (requestIdentity !== projectsRequestIdentity) return;
				if (cause) {
					projectsReadError = cause instanceof Error ? cause.message : 'Could not load projects.';
					return;
				}
				projects = items ?? [];
				projectsLoaded = true;
				projectsReadError = '';
			}
		});
	});
	onMount(() => {
		const disposeDeployments = sdk.resources.subscribe({
			identity: { kind: 'deployments' },
			read: () => sdk.deployments.list().then((result) => result.data),
			onValue: (items, cause) => {
				deployments = cause ? null : (items ?? []);
				deploymentError = cause
					? cause instanceof Error
						? cause.message
						: 'Could not load deployments.'
					: '';
			}
		});
		const disposeKeys = sdk.resources.subscribe({
			identity: { kind: 'repository_keys' },
			read: () => sdk.repositoryKeys.list().then((result) => result.data),
			onValue: (items, cause) => {
				if (cause) {
					keysReadError =
						cause instanceof Error ? cause.message : 'Could not load repository keys.';
					return;
				}
				repositoryKeys = items ?? [];
				keysReadError = '';
			}
		});
		return () => {
			projectsRequestIdentity++;
			disposeProjects?.();
			disposeKeys();
			disposeDeployments();
		};
	});
</script>

<svelte:head><title>Projects · Deploy Manager</title></svelte:head>
<svelte:window onkeydown={shortcut} />
<main class="mx-auto w-[min(100%-2rem,var(--content-width))] py-10">
	<div class="flex flex-wrap items-center gap-3">
		<h1>Projects</h1>
		{#if projectsLoaded && !projectsReadError}<span class="rounded-full bg-(--line) px-2.5 text-sm"
				>{projects.length}</span
			>{/if}
		<button
			class="ml-auto flex items-center gap-2 rounded-lg bg-(--primary) px-4 py-2 font-semibold text-white"
			onclick={() => document.getElementById('project-name')?.focus()}
			><Plus size={17} />Add project</button
		>
	</div>
	<p class="sr-only">
		You’re signed in. Connect HTTPS or SSH repositories to browse branches and tags.
	</p>
	<section class="overview">
		<h2 class="sr-only">Your projects</h2>
		<div class="tools">
			<label class="search"
				><Search size={18} /><input
					type="search"
					aria-label="Search projects"
					aria-keyshortcuts="/"
					placeholder="Search projects…"
					id="project-search"
					bind:value={query}
				/><kbd>/</kbd></label
			>
			<select aria-label="Filter by status" bind:value={status}>
				<option>All statuses</option><option>Live</option><option>Failed</option><option
					>Paused</option
				>
			</select>
			<select aria-label="Sort projects" bind:value={order}>
				<option>Last updated</option><option>Name</option><option>Oldest first</option>
			</select>
			<div class="views">
				<button aria-label="Grid view" aria-pressed={!list} onclick={() => (list = false)}
					><LayoutGrid size={17} /></button
				>
				<button aria-label="List view" aria-pressed={list} onclick={() => (list = true)}
					><List size={18} /></button
				>
			</div>
		</div>
		{#if selectedKeyId}
			<p>
				{#if selectedKey}Showing projects using <strong>{selectedKey.name}</strong>{:else}Showing
					projects for the selected repository key{/if}
				<a class="underline" href="/dashboard/projects">Clear key filter</a>
			</p>
		{/if}
		{#if filtered}<button
				class="w-fit font-semibold text-(--accent) underline"
				onclick={clearFilters}>Clear filters</button
			>{/if}
		{#if projectsReadError || deploymentError}
			<div role="alert" class="rounded-lg bg-(--rose) p-3 text-(--err)">
				{#if projectsReadError}<p>Project list could not be refreshed. {projectsReadError}</p>{/if}
				{#if deploymentError}<p>Deployment status unavailable. {deploymentError}</p>{/if}
				<button class="underline" onclick={() => sdk.resources.refresh()}>Try again</button>
			</div>
		{/if}
		{#if !projectsReadError}
			{#if !projectsLoaded}<p role="status">Loading projects…</p>
			{:else if !projects.length}<p>
					{selectedKeyId ? 'No projects use this repository key.' : 'No projects yet.'}
				</p>
			{:else}
				{#if !deployments && !deploymentError}<p role="status">Loading deployments…</p>{/if}
				{#if !visibleProjects.length && deployments}
					<h3 role="status" class="py-8 text-center text-lg font-semibold">No matching projects</h3>
				{:else}
					<ul class={['cards', { list }]}>
						{#each visibleProjects as { project, destinations, updated } (project.id)}
							{@const path = `/dashboard/projects/${encodeURIComponent(project.id)}`}
							<li>
								<div class="identity">
									<div class="flex items-center gap-2">
										<FolderGit2 size={19} class="text-(--accent)" />
										<h3><a href={path}>{project.name}</a></h3>
									</div>
									<code>{project.url}</code>
									{#if project.warning}<p class="text-(--warn)">{project.warning}</p>{/if}
								</div>
								<div class="destinations">
									{#each destinations as item (item.id)}
										<div class="destination">
											<div>
												<a href={`${path}/deployments/${encodeURIComponent(item.id)}`}
													>{item.name}</a
												>
												<p>{item.targetKind} <code>{item.targetName || item.commit}</code></p>
											</div>
											<div class="states">
												{#if item.liveCommit}<span class="live"
														>Live <code title={item.liveCommit}>{item.liveCommit.slice(0, 7)}</code
														></span
													>{:else}<span>No live release</span>{/if}
												<span class={{ failed: failed(item) }}
													>Latest: {item.status === 'live'
														? 'Published'
														: item.status.replaceAll('_', ' ')}</span
												>
												{#if item.targetKind === 'branch'}<span
														class={{ paused: item.automationPaused }}
														>{item.automationPaused ? 'Paused' : 'Automatic'}</span
													>{/if}
											</div>
										</div>
									{:else}
										{#if deployments}<p class="p-4">No deployments</p>{/if}
									{/each}
								</div>
								<div class="foot">
									<span
										>Git {formatBytes(project.gitCacheBytes ?? 0)} · LFS {formatBytes(
											project.lfsCacheBytes ?? 0
										)}</span
									>
									{#if updated}<time datetime={new Date(updated).toISOString()}
											>Updated {new Date(updated).toLocaleDateString()}</time
										>{/if}
								</div>
							</li>
						{/each}
					</ul>
				{/if}
			{/if}
		{/if}
	</section>
	{#if error && parseRepositoryUrl(url).kind === 'ssh'}
		<p class="mt-3 text-sm text-[#58645b]">
			Check <a class="font-semibold text-[#214c30] underline" href="/dashboard/keys"
				>repository keys</a
			>
			and
			<a class="font-semibold text-[#214c30] underline" href="/dashboard/ssh-hosts"
				>SSH host warnings</a
			> before retrying.
		</p>
	{/if}
	{#if error}<p
			role="alert"
			class="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-red-800"
		>
			{error}
		</p>{/if}
	{#if keysReadError}<p
			role="alert"
			class="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-red-800"
		>
			{keysReadError}
		</p>{/if}
	<section class="mt-8 rounded-xl border border-[#e1e6df] bg-white p-5">
		<h2 class="m-0 text-xl font-semibold text-[#243528]">Add a repository</h2>
		<form class="mt-4 grid gap-4 sm:grid-cols-2" onsubmit={createProject}>
			<label class="grid gap-1 text-sm font-medium text-[#354238]"
				>Project name<input
					id="project-name"
					class="min-h-11 rounded-lg border border-[#aeb9ae] px-3"
					bind:value={name}
					required
					maxlength="100"
				/></label
			>
			<label class="grid gap-1 text-sm font-medium text-[#354238]"
				>Repository URL<input
					class="min-h-11 rounded-lg border border-[#aeb9ae] px-3"
					bind:value={url}
					placeholder="https://example.com/owner/site.git or ssh://user@example.com:22/owner/site.git"
					required
				/></label
			>
			{#if parseRepositoryUrl(url).kind === 'ssh'}
				<p class="text-sm text-[#58645b] sm:col-span-2">
					Need a key? <a class="font-semibold text-[#214c30] underline" href="/dashboard/keys"
						>Manage repository keys</a
					>. If the host is unrecognized,
					<a class="font-semibold text-[#214c30] underline" href="/dashboard/ssh-hosts"
						>review SSH host warnings</a
					>.
				</p>
				<label class="grid gap-1 text-sm font-medium text-[#354238]"
					>SSH key
					<select
						class="min-h-11 rounded-lg border border-[#aeb9ae] px-3"
						bind:value={keyId}
						required
					>
						<option value="">Choose a key</option>
						{#each repositoryKeys as key (key.id)}<option value={key.id}
								>{key.name} · {key.fingerprint}</option
							>{/each}
					</select>
				</label>
			{/if}
			<button
				id="add-repository-button"
				class="min-h-11 w-fit rounded-lg bg-[#214c30] px-5 font-semibold text-white disabled:opacity-60"
				disabled={busy}>Add repository</button
			>
		</form>
	</section>
	{#if observedHost && pendingCreate}
		<dialog
			{@attach hostApprovalModal}
			class="app-modal w-[min(100%-2rem,36rem)] rounded-xl border border-amber-400 bg-amber-50 p-5 text-left"
			aria-labelledby="host-approval-title"
		>
			<h2 id="host-approval-title" class="m-0 text-lg font-semibold text-[#243528]">
				Verify this SSH host
			</h2>
			<p class="mt-2 text-sm text-[#354238]">
				Only approve this key after checking its fingerprint through an independent, trusted source.
			</p>
			<dl class="mt-3 grid gap-2 text-sm">
				<div>
					<dt class="font-semibold">Host</dt>
					<dd>{observedHost.host}</dd>
				</div>
				<div>
					<dt class="font-semibold">Port</dt>
					<dd>{observedHost.port}</dd>
				</div>
				<div>
					<dt class="font-semibold">Fingerprint</dt>
					<dd class="font-mono break-all">{observedHost.fingerprint}</dd>
				</div>
			</dl>
			{#if observedHost.warning}<p class="mt-2 text-sm">{observedHost.warning}</p>{/if}
			{#if approvalError}<p role="alert" class="mt-3 text-sm text-red-800">{approvalError}</p>{/if}
			<div class="mt-4 flex gap-3">
				<button
					class="min-h-10 rounded-lg bg-[#214c30] px-4 font-semibold text-white disabled:opacity-60"
					onclick={approveObservedHost}
					disabled={busy}>Approve and add repository</button
				>
				<button
					class="min-h-10 rounded-lg border border-[#aeb9ae] px-4"
					onclick={cancelHostApprovalDialog}
					disabled={busy}>Cancel</button
				>
			</div>
		</dialog>
	{/if}
</main>

<style>
	.overview,
	.cards {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 16px;
	}
	.overview {
		margin-top: 24px;
		font-size: 14px;
	}
	.tools,
	.search,
	.views,
	.states,
	.foot {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.tools,
	.states,
	.foot {
		flex-wrap: wrap;
	}
	.search,
	.views,
	select,
	.cards li {
		background: var(--paper);
		border: 1px solid var(--line);
		border-radius: var(--control-radius);
		box-shadow: var(--shadow);
	}
	.search,
	select {
		padding: 0 10px;
		min-height: 40px;
	}
	.search {
		flex: 1 1 250px;
		max-width: 440px;
		margin-right: auto;
		color: var(--muted);
	}
	.search input {
		flex: 1;
		min-width: 0;
		color: var(--fg);
	}
	kbd {
		padding: 0 6px;
		border: 1px solid var(--line);
		border-radius: 5px;
	}
	.views {
		gap: 2px;
		padding: 3px;
	}
	.views button {
		padding: 7px;
		border-radius: 6px;
		color: var(--muted);
	}
	.views button[aria-pressed='true'] {
		background: var(--soft);
		color: var(--accent);
	}
	.cards li {
		display: flex;
		flex-direction: column;
		border-radius: var(--card-radius);
		color: var(--muted);
		min-width: 0;
	}
	.identity,
	.destination,
	.foot {
		padding: 14px 18px;
	}
	.destination,
	.foot {
		border-top: 1px solid var(--line);
	}
	.overview a {
		font-weight: 700;
		color: var(--accent);
	}
	.overview a:hover {
		text-decoration: underline;
	}
	.identity a {
		font-size: 17px;
		color: var(--fg);
	}
	.destinations {
		flex: 1;
	}
	.states {
		margin-top: 8px;
		font-size: 12px;
	}
	.states span {
		padding: 2px 7px;
		border-radius: 6px;
		background: var(--faint);
	}
	.states .live {
		color: var(--ok);
		background: var(--soft);
	}
	.states .failed {
		color: var(--err);
		background: var(--rose);
	}
	.states .paused {
		color: var(--warn);
		background: var(--gold);
	}
	.foot {
		justify-content: space-between;
		font-size: 12px;
	}
	.list {
		gap: 6px;
	}
	.list :is(.identity, .destination, .foot) {
		padding: 8px 12px;
	}
	@media (max-width: 700px) {
		.search {
			flex-basis: 100%;
			max-width: none;
		}
		select {
			flex: auto;
			padding: 0 4px;
		}
	}
	@media (min-width: 701px) {
		.cards:not(.list) {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.list li {
			display: grid;
			grid-template-columns: 32% 1fr;
			align-items: center;
		}
		.list .foot {
			grid-column: 1;
			justify-content: start;
			border: none;
		}
		.list .destinations {
			grid-column: 2;
			grid-row: 1/3;
		}
		.list .destination:first-child {
			border: none;
		}
	}
	@media (min-width: 1050px) {
		.cards:not(.list) {
			grid-template-columns: repeat(3, minmax(0, 1fr));
		}
		.list .destination {
			display: grid;
			grid-template-columns: 40% 1fr;
			align-items: center;
		}
		.list .states {
			margin: 0;
		}
	}
</style>

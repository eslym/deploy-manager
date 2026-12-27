<script lang="ts">
	import { BrowserSDKError, sdk } from '#lib/sdk/index.js';
	import { isValidPublicationFolder } from '#lib/publication-folder.js';
	import PublicationFolder from './PublicationFolder.svelte';
	import { PublicationStatusUnavailableError } from '#lib/publication-status.js';
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import { ChevronRight } from '@lucide/svelte';
	import { targetIcons } from '#lib/target-icons.js';
	import type { Deployment } from '#lib/sdk/deployments.js';
	import type { ProjectSection } from '#lib/project-sections.js';
	import LatestJob from './LatestJob.svelte';

	import { formatRefsError, targetInput, type Ref } from '#lib/deployment-target.js';
	import DeploymentTarget from './DeploymentTarget.svelte';
	import ActivityFeed from './ActivityFeed.svelte';
	let {
		projectId,
		onCount,
		section
	}: {
		projectId: string;
		onCount: (count: number | null) => void;
		section: ProjectSection;
	} = $props();
	let listError = $state('');
	let refs = $state.raw<Ref[]>([]);
	let refsLoaded = $state(false);
	let refsError = $state('');
	let rootError = $state('');
	let deploymentsLoaded = $state(false);
	let lastFetched = $state<string | null>(null);
	let deployments = $state.raw<Deployment[]>([]);
	let name = $state('');
	let publicationPath = $state('');
	let publicationRoot = $state('');
	let selectedRef = $state('');
	let commit = $state('');
	let error = $state('');
	let busy = $state(false);
	let viewVersion = 0;
	let refreshController: AbortController | undefined;
	let selectedTarget = $derived(targetInput(refs, selectedRef, commit));
	let validPublicationPath = $derived(isValidPublicationFolder(publicationPath));

	async function listDeployments() {
		try {
			return (await sdk.deployments.list()).data;
		} catch (cause) {
			if (
				cause instanceof BrowserSDKError &&
				cause.outcome.kind === 'server' &&
				cause.outcome.status === 503
			) {
				throw new PublicationStatusUnavailableError(
					'Publication status is unavailable. Do not rely on a previously shown document root until status can be verified. Try again shortly.'
				);
			}
			throw cause;
		}
	}

	async function create(event: SubmitEvent) {
		event.preventDefault();
		if (busy || listError || !selectedTarget || !validPublicationPath || !publicationRoot) return;
		busy = true;
		error = '';
		try {
			const outcome = await sdk.deployments.create({
				...selectedTarget,
				projectId,
				name,
				publicationPath
			});
			if (outcome.code !== 'deployment.created') {
				throw new Error(
					'Could not confirm whether the deployment was accepted. Refresh the deployment list before trying again.'
				);
			}
			const result = outcome.data;
			if (!result.id || result.status !== 'queued' || !result.jobId) {
				throw new Error(
					'Could not confirm the new deployment. Refresh the page before trying again.'
				);
			}
			await goto(`/dashboard/projects/${projectId}/deployments/${result.id}`);
		} catch (cause) {
			if (cause instanceof BrowserSDKError && cause.outcome.code === 'publication.path_conflict') {
				error = 'That publication path is unavailable. Choose an unused folder name.';
				return;
			}
			error =
				cause instanceof BrowserSDKError &&
				(cause.outcome.kind !== 'server' || cause.outcome.status >= 500)
					? 'Could not confirm whether the deployment was accepted. Refresh the deployment list before trying again.'
					: cause instanceof Error
						? cause.message
						: 'Could not create deployment.';
		} finally {
			busy = false;
		}
	}

	async function refreshRefs() {
		if (busy) return;
		refreshController?.abort();
		const controller = new AbortController();
		refreshController = controller;
		busy = true;
		refsError = '';
		try {
			await sdk.projects.refresh(projectId, controller.signal);
		} catch (cause) {
			if (controller.signal.aborted) return;
			refsError = formatRefsError(cause, refsLoaded, 'refresh');
		} finally {
			if (refreshController === controller) {
				refreshController = undefined;
				busy = false;
			}
		}
	}

	onMount(() => {
		onCount(null);
		const id = projectId;
		const version = ++viewVersion;
		const current = () => version === viewVersion && id === projectId;
		const disposers = [
			sdk.resources.subscribe({
				identity: { kind: 'deployments' },
				read: listDeployments,
				onValue: (all, cause) => {
					if (!current()) return;
					if (cause) {
						deployments = [];
						deploymentsLoaded = false;
						onCount(null);
						listError = cause instanceof Error ? cause.message : 'Could not load deployments.';
						return;
					}
					deployments = all!.filter((item) => item.projectId === id);
					deploymentsLoaded = true;
					onCount(deployments.length);
					listError = '';
				}
			}),
			sdk.resources.subscribe({
				identity: { kind: 'projects' },
				read: () => sdk.projects.list().then((result) => result.data),
				onValue: (projects, cause) => {
					if (!current()) return;
					if (cause) {
						error = cause instanceof Error ? cause.message : 'Could not load project details.';
						return;
					}
					lastFetched = projects!.find((project) => project.id === id)?.lastFetched ?? null;
				}
			}),
			sdk.resources.subscribe({
				identity: { kind: 'refs', projectId: id },
				read: () => sdk.projects.refs(id).then((result) => result.data),
				onValue: (cachedRefs, cause) => {
					if (!current()) return;
					if (cause) {
						refsError = formatRefsError(cause, refsLoaded, 'load');
						return;
					}
					refs = cachedRefs!;
					refsError = '';
					refsLoaded = true;
				}
			}),
			sdk.resources.subscribe({
				identity: { kind: 'root' },
				read: () => sdk.deployments.root().then((outcome) => outcome.data),
				onValue: (root, cause) => {
					if (!current()) return;
					if (cause) {
						publicationRoot = '';
						rootError =
							cause instanceof PublicationStatusUnavailableError
								? cause.message
								: 'Could not load the publication root.';
						return;
					}
					publicationRoot = root!.publicationRoot;
					rootError = '';
				}
			})
		];
		return () => {
			for (const dispose of disposers) dispose();
			++viewVersion;
			refreshController?.abort();
		};
	});
</script>

{#if section === 'History'}
	<section aria-labelledby="history-heading">
		<h2 id="history-heading" class="mb-4">Deployment history</h2>
		{#if listError}
			<p role="alert" class="feedback error">
				{listError}
				<button class="underline" onclick={() => sdk.resources.refresh({ kind: 'deployments' })}
					>Retry</button
				>
			</p>
		{:else if deploymentsLoaded}
			<ActivityFeed {projectId} {deployments} />
		{:else}
			<p role="status">Loading deployments…</p>
		{/if}
	</section>
{:else if section === 'Overview'}
	<section aria-labelledby="deployments-heading">
		<h2 id="deployments-heading">Deployments</h2>
		{#if listError}
			<p role="alert" class="feedback error mt-4">
				{listError}
				<button class="underline" onclick={() => location.reload()}>Reload page</button>
			</p>
		{:else if !deploymentsLoaded}
			<p role="status" class="notice">Loading deployments…</p>
		{:else if !deployments.length}
			<p class="notice">No deployments for this project yet.</p>
			<a class="text-sm font-semibold text-(--accent) underline" href="#create-heading"
				>Add a deployment</a
			>
		{:else}
			<ul>
				{#each deployments as item (item.id)}
					{@const Icon = targetIcons[item.targetKind]}
					<li>
						<div>
							<h3>
								<a href={`/dashboard/projects/${projectId}/deployments/${item.id}`}>
									{item.name}<ChevronRight size={16} aria-hidden="true" />
								</a>
							</h3>
							<p class="target">
								<Icon size={15} aria-hidden="true" />
								<span>Target {item.targetKind}: <code>{item.targetName || item.commit}</code></span>
							</p>
						</div>
						<div>
							<p>Publication path: <code>{item.publicationPath}</code></p>
							{#if item.liveCommit}
								<p>Live commit: <code>{item.liveCommit}</code></p>
							{:else}
								<p>No live release</p>
							{/if}
							<LatestJob {projectId} deploymentId={item.id} />
						</div>
						<div class="state">
							<p class="publication">
								Publication status:
								<span class="pill" data-status={item.status}>
									{item.status.replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase())}
								</span>
							</p>
							{#if item.targetKind === 'branch'}
								<p class={{ paused: item.automationPaused }}>
									{item.automationPaused
										? 'Automatic deployment paused'
										: 'Automatic deployment enabled'}
								</p>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	</section>

	<section aria-labelledby="create-heading">
		<h2 id="create-heading" tabindex="-1">New deployment</h2>
		<form class="mt-4 grid grid-cols-1 gap-4" onsubmit={create}>
			<DeploymentTarget
				{refs}
				{busy}
				loaded={refsLoaded}
				error={refsError}
				{lastFetched}
				refresh={refreshRefs}
				bind:selection={selectedRef}
				bind:commit
			/>
			<div class="fields">
				<label class="deployment-field"
					>Deployment name
					<input bind:value={name} disabled={busy} maxlength="100" required />
				</label>
				<div class="grid min-w-0 grid-cols-1 gap-2">
					<PublicationFolder
						root={publicationRoot}
						bind:folder={publicationPath}
						disabled={busy}
						error={rootError}
					/>
				</div>
			</div>
			{#if error}<p role="alert" class="feedback error">{error}</p>{/if}
			<p class="deployment-hint">
				Creating a deployment queues publication. Check the latest job to see when it goes live.
			</p>
			<button
				class="primary-action justify-self-start"
				disabled={busy ||
					!selectedTarget ||
					!validPublicationPath ||
					!publicationRoot ||
					!!listError}>Create deployment</button
			>
		</form>
	</section>
{/if}

<style>
	section:not([aria-labelledby='history-heading']) {
		container-type: inline-size;
		min-width: 0;
		padding: clamp(16px, 2vw, 22px);
		border: 1px solid var(--line);
		border-radius: var(--card-radius);
		background: var(--paper);
		box-shadow: var(--shadow);
	}

	li,
	.notice {
		margin-top: 16px;
		padding-top: 16px;
		border-top: 1px solid var(--line);
		color: var(--muted);
		font-size: 13px;
	}

	li {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) 240px;
		align-items: center;
		gap: 16px;
	}

	li > div {
		display: grid;
		gap: 5px;
		min-width: 0;
	}

	a,
	.target,
	.publication,
	.pill {
		display: inline-flex;
		align-items: center;
		gap: 6px;
	}

	a {
		color: var(--accent);
		font-size: 16px;
		font-weight: 700;
		letter-spacing: -0.028em;
	}

	a:hover {
		text-decoration: underline;
	}

	code {
		color: var(--fg);
		white-space: pre-wrap;
	}

	.state {
		justify-items: end;
	}

	.publication {
		flex-wrap: wrap;
	}

	.pill {
		background: var(--faint);
		color: var(--fg);
		border-radius: 15px;
		padding: 1px 9px;
		font-weight: 600;
		line-height: 22px;
	}

	.pill::before {
		content: '';
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: currentColor;
	}

	[data-status='live'] {
		color: var(--ok);
		background: var(--soft);
	}

	[data-status$='failed'] {
		background: var(--rose);
	}

	[data-status$='failed'] {
		color: var(--err);
	}

	.paused {
		color: var(--warn);
		font-weight: 600;
	}

	.fields {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
		align-items: start;
		gap: 14px;
	}

	@container (max-width: 820px) {
		li {
			grid-template-columns: 1fr;
			gap: 8px;
		}

		.state {
			display: flex;
			align-items: center;
			flex-wrap: wrap;
			gap: 10px;
		}
	}
</style>

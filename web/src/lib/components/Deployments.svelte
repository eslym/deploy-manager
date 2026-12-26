<script lang="ts">
	import { BrowserSDKError, sdk } from '#lib/sdk/index.js';
	import {
		isReservedPublicationFolder,
		isValidPublicationFolder,
		publicationFolderPattern,
		publicationFolderPreview
	} from '#lib/publication-folder.js';
	import { PublicationStatusUnavailableError } from '#lib/publication-status.js';
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import { ChevronRight, GitBranch, GitCommitHorizontal, Tag } from '@lucide/svelte';
	import type { Deployment } from '#lib/sdk/deployments.js';
	import LatestJob from './LatestJob.svelte';

	import { targetInput, type Ref } from '#lib/deployment-target.js';
	import DeploymentTarget from './DeploymentTarget.svelte';
	let { projectId, onCount }: { projectId: string; onCount: (count: number | null) => void } =
		$props();
	const icons = { branch: GitBranch, tag: Tag, commit: GitCommitHorizontal };
	let listError = $state('');
	let refs = $state.raw<Ref[]>([]);
	let refsLoaded = false;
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
	let reservedPublicationPath = $derived(isReservedPublicationFolder(publicationPath));
	let validPublicationPath = $derived(isValidPublicationFolder(publicationPath));
	let publicationPreview = $derived(publicationFolderPreview(publicationRoot, publicationPath));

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
		error = '';
		try {
			await sdk.projects.refresh(projectId, controller.signal);
		} catch (cause) {
			if (controller.signal.aborted) return;
			const message = cause instanceof Error ? cause.message : 'Could not refresh targets.';
			error = refsLoaded
				? `${message} Refresh and try again. Your current branches and tags are still shown.`
				: message;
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
						const message = cause instanceof Error ? cause.message : 'Could not load targets.';
						error = refsLoaded
							? `${message} Refresh and try again. Your current branches and tags are still shown.`
							: message;
						return;
					}
					refs = cachedRefs!;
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
						error =
							cause instanceof PublicationStatusUnavailableError
								? cause.message
								: 'Could not load the publication root.';
						return;
					}
					publicationRoot = root!.publicationRoot;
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

<section aria-labelledby="deployments-heading">
	<h2 id="deployments-heading">Deployments</h2>
	{#if listError}
		<p role="alert" class="notice">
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
				{@const Icon = icons[item.targetKind]}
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
						<LatestJob deploymentId={item.id} />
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
	{#if error}<p
			role="alert"
			class="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-red-800"
		>
			{error}
		</p>{/if}
	<div class="mt-4 flex flex-wrap items-center justify-between gap-3">
		<p class="text-sm text-[#58645b]">
			{lastFetched
				? `Last fetched ${new Date(lastFetched).toLocaleString()}.`
				: 'Targets have not been fetched yet.'}
		</p>
		<button
			class="min-h-11 rounded-lg border border-[#aeb9ae] px-4 font-semibold text-[#214c30] disabled:opacity-60"
			onclick={refreshRefs}
			disabled={busy}>Refresh branches and tags</button
		>
	</div>
	<form class="mt-4 grid gap-4" onsubmit={create}>
		<DeploymentTarget {refs} {busy} bind:selection={selectedRef} bind:commit />
		<div class="fields">
			<label class="grid gap-1 text-sm font-medium text-[#354238]"
				>Deployment name
				<input
					class="min-h-11 rounded-lg border border-[#aeb9ae] px-3"
					bind:value={name}
					disabled={busy}
					maxlength="100"
					required
				/>
			</label>
			<label class="grid gap-1 text-sm font-medium text-[#354238]"
				>Publication folder
				<input
					class="min-h-11 rounded-lg border border-[#aeb9ae] px-3"
					bind:value={publicationPath}
					disabled={busy}
					aria-describedby="publication-folder-hint"
					pattern={publicationFolderPattern}
					maxlength="100"
					required
				/>
				<span id="publication-folder-hint" class="text-xs font-normal text-[#58645b]"
					>One folder name, with no slashes. Use letters, numbers, dots, hyphens or underscores;
					start with a letter or number.</span
				>
				{#if reservedPublicationPath}
					<span class="text-xs font-normal text-red-800"
						>This folder name is reserved. Choose another.</span
					>
				{:else if publicationPath && !validPublicationPath}
					<span class="text-xs text-red-800">Enter a single folder name, not a path.</span>
				{/if}
			</label>
		</div>
		<div class="preview" aria-live="polite">
			{#if publicationRoot}
				<p>Publication root: <code>{publicationRoot}</code></p>
			{/if}
			{#if publicationPreview}
				<p class="min-w-0 self-center text-sm text-[#58645b]">
					Full path: <code class="break-all">{publicationPreview}</code>
				</p>
			{/if}
		</div>
		<p class="text-sm text-[#58645b]">
			Creating a deployment queues publication. Check the latest job to see when it goes live.
		</p>
		<button
			class="min-h-11 w-fit self-start rounded-lg bg-[#214c30] px-5 font-semibold text-white disabled:opacity-60"
			disabled={busy || !selectedTarget || !validPublicationPath || !publicationRoot || !!listError}
			>Create deployment</button
		>
	</form>
</section>

<style>
	section {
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

	[data-status$='failed'],
	.notice[role='alert'] {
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

	.preview {
		padding: 12px;
		border-radius: var(--control-radius);
		background: var(--faint);
		color: var(--muted);
		font-size: 13px;
	}

	label,
	input {
		min-width: 0;
		background: var(--paper);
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

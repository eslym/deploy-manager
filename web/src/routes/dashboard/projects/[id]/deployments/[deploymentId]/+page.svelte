<script lang="ts">
	import { BrowserSDKError, sdk } from '#lib/sdk/index.js';
	import type { Deployment, DeploymentJob as Job } from '#lib/sdk/deployments.js';
	import {
		isReservedPublicationFolder,
		isValidPublicationFolder,
		publicationFolderPattern,
		publicationFolderPreview
	} from '#lib/publication-folder.js';
	import { PublicationStatusUnavailableError } from '#lib/publication-status.js';
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { onDestroy, tick } from 'svelte';
	import RollbackHistory from '#lib/components/RollbackHistory.svelte';
	import {
		ArrowLeft,
		FileText,
		GitCommitHorizontal,
		Pause,
		Play,
		RefreshCw,
		Rocket,
		Trash2
	} from '@lucide/svelte';

	import DeploymentTarget from '#lib/components/DeploymentTarget.svelte';
	import { targetInput, targetKey, type Ref } from '#lib/deployment-target.js';
	type Project = { id: string; name: string; lastFetched: string | null };
	let projectId = $derived(page.params.id);
	let deploymentId = $derived(page.params.deploymentId);
	let project = $state.raw<Project | null>(null);
	let item = $state.raw<Deployment | null>(null);
	let refs = $state.raw<Ref[]>([]);
	let refsLoaded = false;
	let jobs = $state.raw<Job[] | null>(null);
	let openLog = $state<string | null>(null);
	let historyStatus = $state<'loading' | 'loaded' | 'error'>('loading');
	let historyError = $state('');
	let targetSelection = $state('');
	let commit = $state('');
	let queuedTarget = $state('');
	let error = $state('');
	let publicationStatusError = $state('');
	let refsError = $state('');
	let loading = $state(true);
	let missing = $state(false);
	let busy = $state(false);
	type Action = 'Deploy' | 'Hard re-deploy' | 'Delete deployment';
	let confirmation = $state<Action | null>(null);
	let acceptedJob = $state('');
	let cleanupPending = $state(false);
	let latest = $derived(jobs?.[0]);
	let blocked = $derived(
		cleanupPending ||
			['deleting', 'deletion_failed', 'recovery_required'].includes(item?.status ?? '')
	);
	let trigger: HTMLButtonElement;
	function review(action: Action, button: HTMLButtonElement) {
		trigger = button;
		confirmation = action;
	}
	async function cancelAction(event: Event) {
		event.preventDefault();
		const button = trigger;
		confirmation = null;
		await tick();
		if (button.isConnected && !confirmation) button.focus();
	}
	function modal(dialog: HTMLDialogElement) {
		dialog.showModal();
		return () => dialog.close();
	}
	function confirmAction(id: string) {
		if (busy || blocked || item?.id !== id || deploymentId !== id) return;
		const action = confirmation;
		confirmation = null;
		if (action === 'Delete deployment') return deleteDeployment(id);
		if (action === 'Deploy') return deploy(id);
		if (action === 'Hard re-deploy') return hardRedeploy(id);
	}
	let publicationRoot = $state('');
	let moveOpen = $state(false);
	let movePath = $state('');
	let moveConfirmation = $state<{ oldPath: string; newPath: string } | null>(null);
	let moveRootError = $state('');
	let reservedMovePath = $derived(isReservedPublicationFolder(movePath));
	let validMovePath = $derived(isValidPublicationFolder(movePath));
	let movePreview = $derived(publicationFolderPreview(publicationRoot, movePath));
	let viewVersion = 0;
	let refreshController: AbortController | undefined;
	let target = $derived(targetInput(refs, targetSelection, commit));
	let changed = $derived(item && target && targetKey(item) !== targetKey(target));
	const jobStatus = (job: Job) =>
		job.status === 'failed' && job.log.toLowerCase().includes('interrupted')
			? 'Interrupted'
			: ({
					succeeded: 'Succeeded',
					noop: 'No changes',
					failed: 'Failed',
					superseded: 'Superseded',
					interrupted: 'Interrupted',
					queued: 'Queued',
					running: 'Running'
				}[job.status] ?? job.status);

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

	function mutationError(cause: unknown, fallback: string, uncertain: string) {
		if (cause instanceof BrowserSDKError) {
			if (cause.outcome.kind !== 'server') return uncertain;
			if (cause.outcome.status >= 500) return uncertain;
			if (cause.outcome.status === 409 && cause.outcome.code === 'request.conflict')
				return 'The deployment changed while you were editing it. Refresh and review before trying again.';
		}
		return cause instanceof Error ? cause.message : fallback;
	}

	function refreshActiveReads() {
		sdk.resources.refresh();
	}

	async function refreshRefs() {
		if (busy || !project || !item || !projectId) return;
		refreshController?.abort();
		const controller = new AbortController();
		refreshController = controller;
		busy = true;
		error = '';
		refsError = '';
		try {
			await sdk.projects.refresh(projectId, controller.signal);
			if (controller.signal.aborted) return;
			refreshActiveReads();
		} catch (cause) {
			if (controller.signal.aborted) return;
			const message = cause instanceof Error ? cause.message : 'Could not refresh targets.';
			refsError = refsLoaded
				? `${message} Refresh and try again. Your current branches and tags are still shown.`
				: message;
		} finally {
			if (refreshController === controller) {
				refreshController = undefined;
				busy = false;
			}
		}
	}

	async function runDeploymentAction(
		action: () => Promise<{ code: string; data: unknown }>,
		expectedCode: string,
		fallbackError: string
	) {
		if (busy || !item || !project) return;
		const version = viewVersion;
		busy = true;
		error = '';
		try {
			const outcome = await action();
			if (version !== viewVersion) return;
			if (outcome.code !== expectedCode) {
				error =
					'Could not confirm whether this action was accepted. Check Latest attempt before trying again.';
				return;
			}
			const data = outcome.data;
			if (data && typeof data === 'object' && 'jobId' in data && typeof data.jobId === 'string')
				acceptedJob = jobs?.some((job) => job.id === data.jobId) ? '' : data.jobId;
			refreshActiveReads();
		} catch (cause) {
			if (version !== viewVersion) return;
			error = mutationError(
				cause,
				fallbackError,
				'Could not confirm whether this action was accepted. Check Latest attempt before trying again.'
			);
		} finally {
			if (version === viewVersion) busy = false;
		}
	}
	async function deploy(id: string) {
		return runDeploymentAction(
			() => sdk.deployments.deploy(id),
			'deployment.queued',
			'Could not start deployment.'
		);
	}
	async function hardRedeploy(id: string) {
		return runDeploymentAction(
			() => sdk.deployments.hardRedeploy(id),
			'deployment.hard_redeploy_queued',
			'Could not start hard re-deploy.'
		);
	}
	async function setAutomationPaused(id: string, paused: boolean) {
		if (item?.targetKind !== 'branch') return;
		return runDeploymentAction(
			() => (paused ? sdk.deployments.pause(id) : sdk.deployments.resume(id)),
			paused ? 'deployment.paused' : 'deployment.resumed',
			'Could not update automatic deployment.'
		);
	}
	async function changeTarget(id: string) {
		if (busy || !item || !project || !target || !changed) return;
		const requested = target;
		queuedTarget = '';
		const version = viewVersion;
		busy = true;
		error = '';
		try {
			const outcome = await sdk.deployments.changeTarget(id, requested);
			if (version !== viewVersion) return;
			if (outcome.code !== 'deployment.target_changed' || !outcome.data.jobId) {
				error =
					'Could not confirm whether the target change was accepted. Refresh deployment details before trying again.';
				return;
			}
			queuedTarget = targetKey(requested);
			refreshActiveReads();
		} catch (cause) {
			if (version !== viewVersion) return;
			error = mutationError(
				cause,
				'Could not change the deployment target.',
				'Could not confirm whether the target change was accepted. Refresh deployment details before trying again.'
			);
		} finally {
			if (version === viewVersion) busy = false;
		}
	}
	async function deleteDeployment(id: string) {
		if (busy || !item || !project) return;
		const currentProjectId = projectId;
		const currentDeploymentId = deploymentId;
		const currentView = viewVersion;
		const isCurrent = () =>
			currentView === viewVersion &&
			currentProjectId === projectId &&
			currentDeploymentId === deploymentId;
		busy = true;
		error = '';
		try {
			await sdk.deployments.delete(id);
			if (!isCurrent()) return;
			await goto(`/dashboard/projects/${projectId}`);
		} catch (cause) {
			if (!isCurrent()) return;
			if (
				cause instanceof BrowserSDKError &&
				cause.outcome.kind === 'server' &&
				cause.outcome.status === 503 &&
				cause.outcome.code === 'operation.cleanup_pending' &&
				cause.outcome.data &&
				typeof cause.outcome.data === 'object' &&
				'operationAccepted' in cause.outcome.data &&
				cause.outcome.data.operationAccepted === true &&
				'recoveryRequired' in cause.outcome.data &&
				cause.outcome.data.recoveryRequired === true
			) {
				cleanupPending = true;
				refreshActiveReads();
				return;
			}
			error = mutationError(
				cause,
				'Could not delete the deployment.',
				'Could not confirm whether the deployment was deleted. Refresh to check its status before trying again.'
			);
		} finally {
			if (isCurrent()) busy = false;
		}
	}

	async function moveDeployment(id: string) {
		const confirmation = moveConfirmation;
		const currentProjectId = projectId;
		const currentDeploymentId = deploymentId;
		const currentView = viewVersion;
		const isCurrent = () =>
			currentView === viewVersion &&
			currentProjectId === projectId &&
			currentDeploymentId === deploymentId;
		if (
			busy ||
			!item ||
			!project ||
			!confirmation ||
			!validMovePath ||
			confirmation.oldPath !== item.publicationPath ||
			confirmation.newPath !== movePreview
		)
			return;
		busy = true;
		error = '';
		try {
			await sdk.deployments.move(id, {
				publicationPath: movePath,
				expectedPublicationPath: confirmation.oldPath,
				confirm: true
			});
			if (!isCurrent()) return;
			moveConfirmation = null;
			movePath = '';
			moveOpen = false;
			refreshActiveReads();
		} catch (cause) {
			if (!isCurrent()) return;
			moveConfirmation = null;
			const code = cause instanceof BrowserSDKError ? cause.outcome.code : undefined;
			error =
				code === 'publication.path_conflict'
					? 'The publication may have changed or the destination is unavailable. Refresh and review the move before trying again.'
					: mutationError(
							cause,
							'Could not move the deployment.',
							'Could not confirm whether the publication moved. Refresh and check its path before trying again.'
						);
		} finally {
			if (isCurrent()) busy = false;
		}
	}

	let resourceDisposers: Array<() => void> = [];
	let scopedDisposers: Array<() => void> = [];
	afterNavigate(({ from, to }) => {
		if (from?.url.pathname === to?.url.pathname && from?.url.hash !== to?.url.hash) return;
		const id = projectId;
		const deployment = deploymentId;
		const version = ++viewVersion;
		refreshController?.abort();
		refreshController = undefined;
		for (const dispose of resourceDisposers) dispose();
		resourceDisposers = [];
		for (const dispose of scopedDisposers) dispose();
		scopedDisposers = [];
		project = null;
		item = null;
		refs = [];
		refsLoaded = false;
		jobs = null;
		openLog = null;
		historyStatus = 'loading';
		missing = false;
		loading = true;
		busy = false;
		error = '';
		publicationStatusError = '';
		refsError = '';
		targetSelection = '';
		commit = '';
		queuedTarget = '';
		confirmation = null;
		acceptedJob = '';
		cleanupPending = false;
		movePath = '';
		moveOpen = false;
		moveConfirmation = null;
		publicationRoot = '';
		moveRootError = '';
		if (!id || !deployment) {
			loading = false;
			missing = true;
			return;
		}
		let projects: Project[] | undefined;
		let deployments: Deployment[] | undefined;
		let scopedKey = '';
		const current = () =>
			version === viewVersion && id === projectId && deployment === deploymentId;
		const reconcile = () => {
			if (!current() || !projects || !deployments) return;
			const foundProject = projects.find((candidate) => candidate.id === id);
			const found = deployments.find(
				(candidate) => candidate.id === deployment && candidate.projectId === id
			);
			if (!foundProject || !found) {
				confirmation = null;
				for (const dispose of scopedDisposers) dispose();
				scopedDisposers = [];
				scopedKey = '';
				project = null;
				item = null;
				missing = true;
				loading = false;
				jobs = null;
				return;
			}
			project = foundProject;
			const previousTarget = item && targetKey(item);
			if (item?.publicationPath && item.publicationPath !== found.publicationPath)
				moveConfirmation = null;
			if (
				item &&
				(item.updatedAt !== found.updatedAt || item.publicationPath !== found.publicationPath)
			)
				confirmation = null;
			item = found;
			if (!targetSelection || previousTarget !== targetKey(found)) {
				targetSelection = found.targetKind === 'commit' ? 'commit' : targetKey(found);
				commit = found.targetKind === 'commit' ? found.commit : '';
				if (queuedTarget !== targetKey(found)) queuedTarget = '';
			}
			loading = false;
			missing = false;
			publicationStatusError = '';
			const nextKey = `${id}:${deployment}`;
			if (scopedKey === nextKey) return;
			scopedKey = nextKey;
			scopedDisposers.push(
				sdk.resources.subscribe({
					identity: { kind: 'refs', projectId: id },
					read: () => sdk.projects.refs(id).then((result) => result.data),
					onValue: (value, cause) => {
						if (!current()) return;
						if (cause) {
							const message = cause instanceof Error ? cause.message : 'Could not load targets.';
							refsError = refsLoaded
								? `${message} Refresh and try again. Your current branches and tags are still shown.`
								: message;
							return;
						}
						refs = value!;
						refsLoaded = true;
						refsError = '';
					}
				}),
				sdk.resources.subscribe({
					identity: { kind: 'jobs', deploymentId: deployment },
					read: () => sdk.deployments.jobs(deployment).then((outcome) => outcome.data),
					onValue: (value, cause) => {
						if (!current()) return;
						if (cause) {
							historyStatus = 'error';
							historyError = 'The history could not be refreshed. Try again shortly.';
							return;
						}
						jobs = value!;
						if (jobs.some((job) => job.id === acceptedJob)) acceptedJob = '';
						historyStatus = 'loaded';
						historyError = '';
					}
				}),
				sdk.resources.subscribe({
					identity: { kind: 'root' },
					read: () => sdk.deployments.root().then((outcome) => outcome.data),
					onValue: (value, cause) => {
						if (!current()) return;
						if (cause) {
							publicationRoot = '';
							moveRootError =
								'Could not load the publication root. Refresh the page to move this deployment.';
							return;
						}
						publicationRoot = value!.publicationRoot;
						moveRootError = '';
					}
				})
			);
		};
		resourceDisposers.push(
			sdk.resources.subscribe({
				identity: { kind: 'deployment', projectId: id, deploymentId: deployment },
				read: listDeployments,
				onValue: (value, cause) => {
					if (!current()) return;
					if (cause) {
						if (cause instanceof PublicationStatusUnavailableError) {
							publicationStatusError = cause.message;
							confirmation = null;
							deployments = undefined;
							for (const dispose of scopedDisposers) dispose();
							scopedDisposers = [];
							scopedKey = '';
							project = null;
							item = null;
							refs = [];
							refsLoaded = false;
							refsError = '';
							jobs = null;
							publicationRoot = '';
							missing = false;
							moveConfirmation = null;
							moveOpen = false;
							movePath = '';
							error = '';
						} else {
							error = cause instanceof Error ? cause.message : 'Could not load deployment.';
						}
						loading = false;
						return;
					}
					deployments = value!;
					reconcile();
				}
			}),
			sdk.resources.subscribe({
				identity: { kind: 'projects' },
				read: () => sdk.projects.list().then((result) => result.data),
				onValue: (value, cause) => {
					if (!current()) return;
					if (cause) {
						error = cause instanceof Error ? cause.message : 'Could not load project.';
						loading = false;
						return;
					}
					projects = value!;
					reconcile();
				}
			})
		);
	});
	onDestroy(() => {
		++viewVersion;
		for (const dispose of resourceDisposers) dispose();
		for (const dispose of scopedDisposers) dispose();
		refreshController?.abort();
	});
</script>

<svelte:head><title>{item?.name ?? 'Deployment'} · Deploy Manager</title></svelte:head>
<main>
	<a class="back" href={`/dashboard/projects/${projectId}`}
		><ArrowLeft size={16} />{project?.name ?? 'Project'}</a
	>
	{#if loading}
		<h1 class="mt-5 text-3xl font-semibold text-[#243528]">Loading deployment…</h1>
	{:else if missing}
		<h1 class="mt-5 text-3xl font-semibold text-[#243528]">Deployment not found</h1>
		<p class="mt-3 text-[#58645b]">
			This deployment may have been deleted or does not belong to this project.
		</p>
	{:else if item && project}
		<div class="row mt-4">
			<div>
				<h1>{item.name}</h1>
				<p class="muted mt-1">
					Target {item.targetKind}: <code>{item.targetName || item.commit}</code>
				</p>
			</div>
			<button
				class="action primary"
				disabled={busy || blocked}
				onclick={(event) => review('Deploy', event.currentTarget)}
				><Rocket size={16} />Deploy</button
			>
		</div>
	{:else}
		<h1 class="mt-5 text-3xl font-semibold text-[#243528]">Deployment unavailable</h1>
	{/if}
	{#if error}<p
			role="alert"
			class="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-red-800"
		>
			{error}
		</p>{/if}
	{#if publicationStatusError}<p
			role="alert"
			class="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-red-800"
		>
			{publicationStatusError}
		</p>{/if}
	{#if refsError}<p
			role="alert"
			class="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-red-800"
		>
			{refsError}
		</p>{/if}
	{#if cleanupPending}
		<p role="alert" class="mt-4 rounded-lg bg-amber-50 p-3 text-amber-900">
			Deployment deletion was accepted, but cleanup is still pending. Refresh before taking further
			action.
		</p>
	{/if}
	{#if error || publicationStatusError || cleanupPending || historyStatus === 'error'}
		<button class="action mt-3" onclick={refreshActiveReads}>Refresh status</button>
	{/if}
	{#if item && project && !missing}
		<section class="stack" aria-label={`Deployment details for ${item.name}`}>
			<div class="overview">
				<section class="panel" aria-label="Live release">
					<div class="row">
						<h2>Live release</h2>
						{#if item.liveCommit && !blocked}<span class="pill good">Live</span>{/if}
					</div>
					{#if blocked}
						<p>Publication status unavailable during cleanup or recovery.</p>
					{:else if item.liveCommit}
						<p class="commit">
							<GitCommitHorizontal size={17} /><code>Live commit: {item.liveCommit}</code>
						</p>
					{:else}
						<p>No live release yet.</p>
					{/if}
					<p class="mt-2 text-sm text-[#58645b]">
						Publication path: <code class="break-all">{item.publicationPath}</code>
					</p>
					<button
						class="action"
						disabled={busy || blocked}
						onclick={(event) => review('Hard re-deploy', event.currentTarget)}
						><RefreshCw size={15} />Hard re-deploy</button
					>
				</section>
				<section class="panel" aria-label="Latest attempt" aria-live="polite">
					<div class="row">
						<h2>Latest attempt</h2>
						{#if latest && !acceptedJob && historyStatus === 'loaded'}
							<span
								class={[
									'pill',
									{
										good: latest.status === 'succeeded',
										failed: ['failed', 'interrupted'].includes(latest.status)
									}
								]}>{jobStatus(latest)}</span
							>
						{/if}
					</div>
					{#if historyStatus === 'error'}
						<p>Latest attempt unavailable. Refresh to check the result.</p>
					{:else if acceptedJob}
						<p>Queued. Waiting for job details…</p>
					{:else if latest}
						<p>
							{latest.force ? 'Hard re-deploy' : 'Deployment'} · {new Date(
								latest.createdAt
							).toLocaleString()}
						</p>
						{#if latest.commit}<code>Commit: {latest.commit}</code>{/if}
						{#if latest.status === 'noop'}<p>The commit was already live. No files changed.</p>{/if}
					{:else}
						<p>{jobs ? 'No attempts yet.' : 'Loading latest attempt…'}</p>
					{/if}
					{#if item.error}<p role="alert" class="text-red-800">{item.error}</p>{/if}
					<a class="back" href="#history">Deployment history ↓</a>
				</section>
			</div>
			<fieldset class="panel" disabled={blocked}>
				<h2>Deployment settings</h2>
				<div class="mt-4 border-t border-[#e1e6df] pt-4">
					<button
						class="min-h-9 rounded-lg border border-[#aeb9ae] px-3 text-sm font-semibold text-[#214c30] disabled:opacity-60"
						onclick={() => {
							moveOpen = !moveOpen;
							moveConfirmation = null;
						}}
						disabled={busy}>Move publication</button
					>
					{#if moveOpen}
						{#if moveRootError}<p role="alert" class="mt-2 text-sm text-red-800">
								{moveRootError}
							</p>{/if}
						<label
							class="mt-3 grid gap-1 text-sm font-medium text-[#354238]"
							for="move-publication-path"
						>
							Publication folder (within the publication root)
							<input
								id="move-publication-path"
								class="min-h-10 rounded-lg border border-[#aeb9ae] px-3"
								bind:value={movePath}
								oninput={() => (moveConfirmation = null)}
								disabled={busy || !publicationRoot}
								maxlength="100"
								pattern={publicationFolderPattern}
							/>
						</label>
						<p class="mt-1 text-xs text-[#58645b]">
							One folder name, with no slashes. Use letters, numbers, dots, hyphens or underscores;
							start with a letter or number.
						</p>
						{#if reservedMovePath}
							<p class="mt-1 text-xs text-red-800">This folder name is reserved. Choose another.</p>
						{/if}
						{#if publicationRoot}<p class="mt-2 text-sm">
								Publication root: <code>{publicationRoot}</code>
							</p>{/if}
						{#if movePath && !validMovePath && !reservedMovePath}
							<p class="text-sm text-red-800">Enter a single folder name, not a path.</p>
						{/if}
						{#if movePreview && movePreview !== item.publicationPath}
							<p class="text-sm">Full path: <code>{movePreview}</code></p>
							<button
								class="mt-3 min-h-9 rounded-lg border border-[#aeb9ae] px-3 text-sm font-semibold text-[#214c30] disabled:opacity-60"
								onclick={() =>
									item &&
									(moveConfirmation = { oldPath: item.publicationPath, newPath: movePreview })}
								disabled={busy}>Review move</button
							>
						{/if}
						{#if moveConfirmation && moveConfirmation.oldPath === item.publicationPath && moveConfirmation.newPath === movePreview}
							<div
								class="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3"
								role="dialog"
								aria-label="Confirm publication move"
								aria-modal="false"
							>
								<p class="text-sm font-semibold text-[#354238]">Move published files?</p>
								<p class="mt-2 text-sm text-[#354238]">
									From: <code class="break-all">{moveConfirmation.oldPath}</code>
								</p>
								<p class="mt-1 text-sm text-[#354238]">
									To: <code class="break-all">{moveConfirmation.newPath}</code>
								</p>
								<p class="mt-2 text-sm font-semibold text-amber-900">
									Update your external web server’s document root to the new path. Until then, the
									site may not be served.
								</p>
								<div class="mt-3 flex flex-wrap gap-2">
									<button
										class="min-h-9 rounded-lg bg-[#214c30] px-3 text-sm font-semibold text-white disabled:opacity-60"
										onclick={() => item && moveDeployment(item.id)}
										disabled={busy}>Confirm move</button
									>
									<button
										class="min-h-9 rounded-lg border border-[#aeb9ae] px-3 text-sm font-semibold disabled:opacity-60"
										onclick={() => (moveConfirmation = null)}
										disabled={busy}>Cancel</button
									>
								</div>
							</div>
						{/if}
					{/if}
				</div>
				<div class="mt-3 flex flex-wrap items-center justify-between gap-3">
					<p class="text-sm text-[#58645b]">
						{project.lastFetched
							? `Last fetched ${new Date(project.lastFetched).toLocaleString()}.`
							: 'Targets have not been fetched yet.'}
					</p>
					<button
						class="min-h-9 rounded-lg border border-[#aeb9ae] px-3 text-sm font-semibold text-[#214c30] disabled:opacity-60"
						onclick={refreshRefs}
						disabled={busy}>Refresh branches and tags</button
					>
				</div>
				{#if item.targetKind === 'branch'}
					<div class="row automation">
						<div>
							<h3 class="font-bold" aria-live="polite">
								{item.automationPaused
									? 'Automatic deployment paused'
									: 'Automatic deployment enabled'}
							</h3>
							{#if item.automationPaused}
								<p>
									Pushes fetch updates without publishing. Manual Deploy publishes the latest branch
									tip without resuming. Resume immediately queues the latest tip.
								</p>
							{:else}
								<p>Pause stops matching pushes from publishing to this deployment only.</p>
							{/if}
						</div>
						<button
							class="action"
							onclick={() => item && setAutomationPaused(item.id, !item.automationPaused)}
							disabled={busy}
						>
							{#if item.automationPaused}
								<Play size={15} />Resume
							{:else}
								<Pause size={15} />Pause
							{/if}
						</button>
					</div>
				{/if}
				<div class="mt-4 grid min-w-0 gap-3 border-t border-[var(--line)] pt-4">
					<h3 class="font-bold">Deployment target</h3>
					<DeploymentTarget {refs} {busy} {item} bind:selection={targetSelection} bind:commit />
					{#if changed && target}
						<div class="rounded-lg bg-[var(--faint)] p-3 text-sm" aria-live="polite">
							<p>From: <code>{targetKey(item)}</code></p>
							<p>To: <code>{targetKey(target)}</code></p>
							<p>
								Changing the target queues a one-off publication. Check the latest job to see when
								it goes live.
							</p>
						</div>
					{:else if queuedTarget}
						<p role="status" class="text-sm">
							Publication queued for <code>{queuedTarget}</code>. Check the latest job for the
							result.
						</p>
					{/if}
					<button
						class="action w-fit"
						onclick={() => item && changeTarget(item.id)}
						disabled={busy || !changed}>Change target</button
					>
				</div>
				{#if item.targetKind === 'branch' && item.targetName && !['deleting', 'deletion_failed', 'recovery_required'].includes(item.status)}
					{#key `${item.id}:${item.targetName}`}
						<RollbackHistory
							projectId={item.projectId}
							deploymentId={item.id}
							deploymentName={item.name}
							branch={item.targetName}
							paused={item.automationPaused}
							bind:busy
							onqueued={refreshActiveReads}
						/>
					{/key}
				{/if}
			</fieldset>
			<section class="panel" id="history" aria-label={`Job history for ${item.name}`}>
				<h2>Deployment history</h2>
				{#if historyStatus === 'loading' && !jobs}
					<p class="muted">Loading history…</p>
				{:else if historyStatus === 'error'}
					<p role="alert" class="danger">
						Could not load deployment history. {historyError}
					</p>
				{/if}
				{#if jobs?.length}
					<ul class="records">
						{#each jobs as job (job.id)}
							{@const expanded = openLog === job.id}
							{@const failed = ['failed', 'interrupted'].includes(job.status)}
							<li>
								<div class="record">
									<span class={['pill', { good: job.status === 'succeeded', failed }]}
										>{jobStatus(job)}</span
									>
									<strong>{job.force ? 'Hard re-deploy' : 'Deployment'}</strong>
									<span class="commit muted">
										<GitCommitHorizontal size={16} />
										{#if job.commit}
											<code title={job.commit}>{job.commit.slice(0, 8)}</code>
										{:else}
											No commit recorded
										{/if}
									</span>
									<time class="muted" datetime={job.createdAt}
										>{new Date(job.createdAt).toLocaleString()}</time
									>
									<button
										class="action"
										aria-expanded={expanded}
										onclick={() => (openLog = expanded ? null : job.id)}
										><FileText size={15} />{expanded ? 'Hide log' : 'View log'}</button
									>
								</div>
								{#if failed}
									<p class="danger">
										This attempt left live files unchanged.
										{#if /ancestor|ancestry/i.test(job.log)}
											Refresh branch history and choose an ancestor of the latest branch tip.
										{:else if /LFS/i.test(job.log)}
											Check that the required Git LFS files are available and the endpoint is
											approved.
										{:else if !job.commit || /commit.*(missing|unavailable|not found)/i.test(job.log)}
											Refresh branches and tags and check that the target commit is available.
										{/if}
									</p>
								{/if}
								{#if expanded}
									<div class="log">
										<h3 class="font-bold">Job log</h3>
										{#if job.commit}<p>Commit: <code>{job.commit}</code></p>{/if}
										<p class="muted">Updated {new Date(job.updatedAt).toLocaleString()}</p>
										<pre>{job.log || 'No log output.'}</pre>
									</div>
								{/if}
							</li>
						{/each}
					</ul>
				{:else if historyStatus === 'loaded'}
					<p class="muted">No deployment history yet.</p>
				{/if}
			</section>
			<button
				class="action danger"
				disabled={busy || blocked}
				onclick={(event) => review('Delete deployment', event.currentTarget)}
				><Trash2 size={16} />Delete deployment</button
			>
		</section>
		{#if confirmation}
			<dialog {@attach modal} oncancel={cancelAction} aria-labelledby="confirm-title">
				<h2 id="confirm-title">{confirmation}</h2>
				<p>{project.name} · <strong>{item.name}</strong></p>
				<code>{item.publicationPath}</code>
				{#if confirmation === 'Delete deployment'}
					<p>Delete “{item.name}” and remove its published files? This cannot be undone.</p>
				{:else}
					{#if item.targetKind === 'branch'}
						<p>Fetch the latest commit on branch <code>{item.targetName}</code>.</p>
					{:else if item.targetKind === 'tag'}
						{#if confirmation === 'Deploy'}
							<p>
								Use the saved commit <code>{item.commit}</code> for tag
								<code>{item.targetName}</code> without resolving the tag again.
							</p>
						{:else}
							<p>
								Fetch and resolve tag <code>{item.targetName}</code> again. It may now point to a different
								commit.
							</p>
						{/if}
					{:else}
						<p>Use the fixed commit <code>{item.commit}</code>.</p>
					{/if}
					<p>
						{confirmation === 'Deploy'
							? 'If the live commit is unchanged, no files will change.'
							: 'Recreate the published files even if the commit is unchanged.'}
					</p>
					{#if item.automationPaused}<p>Automatic deployment will remain paused.</p>{/if}
				{/if}
				<div class="row">
					<button class="action" onclick={cancelAction}>Cancel</button>
					<button
						class={['action primary', { destructive: confirmation === 'Delete deployment' }]}
						disabled={busy || blocked}
						onclick={() => item && confirmAction(item.id)}>{confirmation}</button
					>
				</div>
			</dialog>
		{/if}
	{/if}
</main>

<style>
	main {
		width: min(calc(100% - 2rem), var(--content-width));
		margin: auto;
		padding: 2rem 0 4rem;
		font-size: 14px;
	}
	.stack,
	.overview,
	.panel,
	dialog[open] {
		display: grid;
		gap: 1rem;
		min-width: 0;
	}
	.stack {
		margin-top: 1.5rem;
		grid-template-columns: minmax(0, 1fr);
	}
	.overview {
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 27rem), 1fr));
	}
	.panel,
	dialog {
		background: var(--paper);
		border: 1px solid var(--line);
		border-radius: var(--card-radius);
		padding: clamp(1rem, 3vw, 1.5rem);
		box-shadow: var(--shadow);
		grid-template-columns: minmax(0, 1fr);
		align-content: start;
	}
	.row,
	.commit,
	.action,
	.back {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	.row {
		justify-content: space-between;
		flex-wrap: wrap;
	}
	.row > div,
	input {
		min-width: 0;
		max-width: 100%;
	}
	.muted {
		color: var(--muted);
	}
	.automation {
		background: var(--faint);
		border-radius: var(--control-radius);
		padding: 1rem;
	}
	.automation > div {
		flex: 1 1 24rem;
	}
	.records li {
		border-top: 1px solid var(--line);
		padding: 0.75rem 0;
		overflow-wrap: anywhere;
	}
	.record {
		display: grid;
		grid-template-columns: 8rem 1fr 1fr 1.5fr auto;
		gap: 0.5rem;
		align-items: center;
		justify-items: start;
	}
	.log,
	.records p {
		margin-top: 0.5rem;
	}
	pre {
		margin-top: 0.75rem;
		max-height: 18rem;
		overflow: auto;
		white-space: pre-wrap;
		background: var(--faint);
		border-radius: var(--control-radius);
		padding: 0.75rem;
		font-size: 12px;
	}
	@media (max-width: 52rem) {
		.record {
			grid-template-columns: minmax(0, 1fr) auto;
		}
		.record time {
			grid-column: 1 / -1;
		}
		.record button {
			grid-column: 2;
			grid-row: 2;
			justify-self: end;
		}
	}
	.back,
	.action {
		width: fit-content;
		font-weight: 700;
		color: var(--accent);
	}
	.back:hover {
		text-decoration: underline;
	}
	.action {
		border: 1px solid var(--line);
		border-radius: var(--control-radius);
		min-height: 40px;
		padding: 0.5rem 0.9rem;
		background: var(--paper);
	}
	.action:hover:enabled {
		box-shadow: 0 0 0 1px var(--accent);
	}
	button:disabled {
		opacity: 0.55;
	}
	.primary {
		background: var(--primary);
		color: white;
		border-color: transparent;
	}
	.danger {
		color: var(--err);
	}
	.destructive {
		background: #ac302e;
	}
	.pill {
		font-size: 12px;
		font-weight: 700;
		border-radius: 99px;
		background: var(--faint);
		padding: 0.25rem 0.65rem;
	}
	.good {
		background: var(--soft);
		color: var(--ok);
	}
	.failed {
		background: var(--rose);
		color: var(--err);
	}
	dialog {
		margin: auto;
		width: min(30rem, calc(100% - 2rem));
		max-height: 90dvh;
		overflow: auto;
		overflow-wrap: anywhere;
	}
	dialog::backdrop {
		background: #08161380;
	}
	dialog > code {
		background: var(--faint);
		padding: 0.75rem;
		border-radius: var(--control-radius);
	}
</style>

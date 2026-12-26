<script lang="ts">
	import { BrowserSDKError, sdk, serverErrorCode } from '#lib/sdk/index.js';
	import { formatBytes } from '#lib/format-bytes.js';
	import { onDestroy, tick } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import Deployments from '#lib/components/Deployments.svelte';
	import WebhookSetup from '#lib/components/WebhookSetup.svelte';
	import ReviewDialog from '#lib/components/ReviewDialog.svelte';
	import { modalAttachment } from '#lib/modal.js';
	import { ChevronRight, GitFork, RefreshCw, Search } from '@lucide/svelte';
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
	type Ref = { kind: string; name: string; commit: string };
	type RepositoryKey = {
		id: string;
		name: string;
		algorithm: string;
		bits: number;
		fingerprint: string;
		publicKey: string;
		createdAt: string;
	};
	let projects = $state<Project[]>([]);
	let repositoryKeys = $state<RepositoryKey[]>([]);
	let refs = $state<Record<string, Ref[]>>({});
	let deploymentCount = $state<number | null>(null);
	let cleanupPending = $state(false);
	let checkingDeletion = $state(false);
	let refreshWarning = $state('');
	let assigning = $state(false);
	let keyNotice = $state('');
	let keyError = $state('');
	const deleteModal = modalAttachment(
		() => (projectDeleteConfirmation = ''),
		() => busy,
		'#cancel-delete'
	);
	let keyAssignments = $state<Record<string, string>>({});
	let dirtyKeyAssignments = new SvelteSet<string>();
	let search = $state('');
	let error = $state('');
	let projectsReadError = $state('');
	let keysReadError = $state('');
	let refsReadError = $state('');
	let busy = $state(false);
	const lfsConfirmation = 'I independently verified these LFS destinations';
	let lfsEndpoint = $state('');
	let lfsOrigins = $state('');
	let lfsAllowInternal = $state(false);
	let lfsInternalConfirmation = $state(false);
	let lfsSuggestedEndpoint = $state('');
	let lfsLoading = $state(false);
	let lfsBusy = $state(false);
	let lfsError = $state('');
	let lfsNotice = $state('');
	let lfsSelectionVersion = 0;
	let lfsLoadVersion = 0;
	let lfsReview = $state.raw<{
		projectId: string;
		projectName: string;
		selectionVersion: number;
		payload: Parameters<typeof sdk.lfs.save>[1];
	} | null>(null);
	let projectDeleteConfirmation = $state('');
	let cacheRecreateConfirmation = $state('');
	let cacheRecreateTrigger: HTMLButtonElement | undefined = $state();
	let cacheRecreateTriggerProject = '';
	let cacheRecreateBusy = $state(false);
	let cacheRecoveryRequired = $state(false);
	let cacheRecreateError = $state('');
	let cacheClearedProject = $state('');
	let cacheRecreateNotice = $state('');
	const cacheRecreateModal = modalAttachment(
		() => {
			if (!cacheRecreateBusy) closeCacheRecreateConfirmation();
		},
		() => cacheRecreateBusy,
		'#cache-recreate-confirm'
	);
	let projectReadController: AbortController | undefined;
	let refreshController: AbortController | undefined;
	let cacheReadController: AbortController | undefined;
	let actionController: AbortController | undefined;
	let resourceDisposers: Array<() => void> = [];
	let selected = $derived(page.params.id ?? '');
	const sections = ['Overview', 'History', 'Webhooks', 'Settings'] as const;
	let section = $derived(
		sections.find((name) => name.toLowerCase() === page.url.searchParams.get('tab')) ?? 'Overview'
	);
	let project = $derived(projects.find((item) => item.id === selected));
	let assignedKey = $derived(repositoryKeys.find((key) => key.id === project?.keyId));
	let loading = $state(true);
	let missing = $state(false);
	let visibleRefs = $derived(
		(refs[selected] ?? []).filter((ref) =>
			`${ref.kind} ${ref.name}`.toLowerCase().includes(search.toLowerCase())
		)
	);

	async function loadProjects() {
		projectReadController?.abort();
		const controller = new AbortController();
		projectReadController = controller;
		const projectId = selected;
		try {
			const loaded = (await sdk.projects.list(controller.signal)).data;
			if (controller.signal.aborted || selected !== projectId) return;
			projects = loaded;
			for (const project of projects) {
				if (!dirtyKeyAssignments.has(project.id)) keyAssignments[project.id] = project.keyId ?? '';
			}
			missing = !projects.some((project) => project.id === selected);
			checkingDeletion = false;
			projectsReadError = '';
		} catch (cause) {
			if (!controller.signal.aborted && selected === projectId)
				projectsReadError = cause instanceof Error ? cause.message : 'Could not load projects.';
		}
	}
	async function assignKey(project: Project) {
		if (assigning || busy) return;
		assigning = true;
		actionController?.abort();
		const controller = new AbortController();
		actionController = controller;
		const projectId = project.id;
		const keyId = keyAssignments[projectId];
		keyError = '';
		keyNotice = '';
		try {
			await sdk.projects.assignKey(projectId, { keyId }, controller.signal);
			if (controller.signal.aborted || selected !== projectId) return;
			projects = projects.map((item) => (item.id === projectId ? { ...item, keyId } : item));
			keyNotice = 'SSH key changed. Refresh branches and tags to check access.';
			if (keyAssignments[projectId] === keyId) {
				dirtyKeyAssignments.delete(projectId);
				keyAssignments[projectId] = keyId;
			}
		} catch (cause) {
			if (!controller.signal.aborted && selected === projectId)
				keyError = cause instanceof Error ? cause.message : 'Could not assign the key.';
		} finally {
			if (actionController === controller) assigning = false;
		}
	}
	async function loadLfsSettings(id: string) {
		const selectionVersion = lfsSelectionVersion;
		const loadVersion = ++lfsLoadVersion;
		const isCurrent = () =>
			selectionVersion === lfsSelectionVersion && selected === id && loadVersion === lfsLoadVersion;
		if (selectionVersion !== lfsSelectionVersion || selected !== id) return;
		lfsLoading = true;
		lfsError = '';
		lfsEndpoint = '';
		lfsOrigins = '';
		lfsAllowInternal = false;
		lfsInternalConfirmation = false;
		lfsSuggestedEndpoint = '';
		try {
			const result = (await sdk.lfs.settings(id)).data;
			if (isCurrent()) {
				lfsEndpoint = result.settings.endpoint;
				lfsOrigins = result.settings.objectOrigins.join('\n');
				lfsAllowInternal = result.settings.allowInternal;
				lfsSuggestedEndpoint = result.suggestedEndpoint;
			}
		} catch (cause) {
			if (isCurrent())
				lfsError = cause instanceof Error ? cause.message : 'Could not load LFS settings.';
		} finally {
			if (isCurrent()) lfsLoading = false;
		}
	}
	function resetLfsVerification() {
		lfsInternalConfirmation = false;
		lfsNotice = '';
	}

	function reviewLfsSettings(event: SubmitEvent) {
		event.preventDefault();
		if (
			lfsReview ||
			lfsBusy ||
			lfsLoading ||
			!project ||
			(lfsAllowInternal && !lfsInternalConfirmation)
		)
			return;
		const objectOrigins = lfsOrigins
			.split(/\r?\n/)
			.map((origin) => origin.trim())
			.filter(Boolean);
		lfsReview = {
			projectId: selected,
			projectName: project.name,
			selectionVersion: lfsSelectionVersion,
			payload: {
				endpoint: lfsEndpoint,
				objectOrigins,
				allowInternal: lfsAllowInternal,
				confirmation: lfsConfirmation,
				...(lfsAllowInternal ? { internalConfirmation: lfsConfirmation } : {})
			}
		};
	}

	async function saveLfsSettings() {
		if (!lfsReview || lfsBusy) return;
		const { projectId, selectionVersion, payload } = lfsReview;
		lfsReview = null;
		if (project?.id !== projectId || selectionVersion !== lfsSelectionVersion) return;
		lfsBusy = true;
		lfsError = '';
		lfsNotice = '';
		try {
			await sdk.lfs.save(projectId, payload);
			if (selectionVersion === lfsSelectionVersion && selected === projectId) {
				await loadLfsSettings(projectId);
				if (selectionVersion === lfsSelectionVersion && selected === projectId)
					lfsNotice = 'LFS settings saved.';
			}
		} catch (cause) {
			if (selectionVersion === lfsSelectionVersion && selected === projectId)
				lfsError = cause instanceof Error ? cause.message : 'Could not save LFS settings.';
		} finally {
			if (selectionVersion === lfsSelectionVersion && selected === projectId) lfsBusy = false;
		}
	}
	async function refresh(project: Project) {
		if (busy) return;
		refreshController?.abort();
		const controller = new AbortController();
		refreshController = controller;
		keyNotice = '';
		busy = true;
		try {
			const { data } = await sdk.projects.refresh(project.id, controller.signal);
			if (controller.signal.aborted || selected !== project.id) return;
			refreshWarning = '';
			projects = projects.map((item) =>
				item.id === project.id
					? { ...item, lastFetched: data.lastFetched, warning: data.warning }
					: item
			);
		} catch (cause) {
			if (controller.signal.aborted || selected !== project.id) return;
			const message =
				project.url.startsWith('ssh://') &&
				['git.target_unavailable', 'git.authentication_failed'].includes(
					serverErrorCode(cause) ?? ''
				)
					? 'SSH connection failed. Check the repository key and SSH host warnings.'
					: cause instanceof Error
						? cause.message
						: 'The request could not be completed. Try again.';
			refreshWarning = `Could not update branches and tags. ${message}`;
		} finally {
			if (refreshController === controller) {
				refreshController = undefined;
				busy = false;
			}
		}
	}
	async function deleteProject(project: Project) {
		if (
			busy ||
			cleanupPending ||
			checkingDeletion ||
			deploymentCount !== 0 ||
			projectDeleteConfirmation !== project.id
		)
			return;
		const projectId = project.id;
		const selectionVersion = lfsSelectionVersion;
		const isCurrent = () => selectionVersion === lfsSelectionVersion && selected === projectId;
		busy = true;
		error = '';
		try {
			await sdk.projects.delete(projectId);
			if (!isCurrent()) return;
			projects = projects.filter((item) => item.id !== projectId);
			delete refs[projectId];
			delete keyAssignments[projectId];
			projectDeleteConfirmation = '';
			await goto('/dashboard/projects');
		} catch (cause) {
			if (!isCurrent()) return;
			const code = serverErrorCode(cause);
			const cleanupAccepted =
				cause instanceof BrowserSDKError &&
				cause.outcome.kind === 'server' &&
				cause.outcome.code === 'operation.cleanup_pending' &&
				typeof cause.outcome.data === 'object' &&
				cause.outcome.data !== null &&
				'operationAccepted' in cause.outcome.data &&
				cause.outcome.data.operationAccepted === true &&
				'recoveryRequired' in cause.outcome.data &&
				cause.outcome.data.recoveryRequired === true;
			error =
				code === 'project.has_deployments'
					? "Remove the project's deployments before deleting it."
					: cleanupAccepted
						? `${project.name}: Project deletion was accepted, but cache cleanup is still pending. Refresh to check its status; do not submit the deletion again.`
						: code === 'operation.cleanup_pending'
							? 'Could not confirm whether project deletion was accepted. Refresh to check its status before trying again.'
							: cause instanceof Error
								? cause.message
								: 'Could not confirm whether the project was deleted. Refresh to check its status before trying again.';
			projectDeleteConfirmation = '';
			cleanupPending = cleanupAccepted;
			checkingDeletion = true;
			await loadProjects();
		} finally {
			if (isCurrent()) busy = false;
		}
	}
	async function recreateCache(project: Project) {
		if (cacheRecoveryRequired || cacheRecreateBusy || cacheRecreateConfirmation !== project.id)
			return;
		cacheReadController?.abort();
		const readController = new AbortController();
		cacheReadController = readController;
		cacheRecreateBusy = true;
		cacheRecreateError = '';
		cacheRecreateNotice = '';
		try {
			if (cacheClearedProject !== project.id) {
				await sdk.projects.clearCache(project.id, readController.signal);
				if (readController.signal.aborted || selected !== project.id) return;
				cacheClearedProject = project.id;
			}
			const refreshedProjects: Project[] = (await sdk.projects.list(readController.signal)).data;
			if (readController.signal.aborted || selected !== project.id) return;
			projects = refreshedProjects;
			cacheClearedProject = '';
			cacheRecreateError = '';
			if (cacheRecreateConfirmation === project.id) closeCacheRecreateConfirmation(true);
			if (selected === project.id)
				cacheRecreateNotice = 'Repository storage cleared. Sizes updated.';
		} catch (cause) {
			if (readController.signal.aborted || selected !== project.id) return;
			cacheRecoveryRequired = serverErrorCode(cause) === 'project.cache_recovery_required';
			const cleared = cacheClearedProject === project.id;
			cacheRecreateError = cacheRecoveryRequired
				? `${cleared ? 'Storage was cleared, but the sizes could not be refreshed. ' : ''}Repository cache recovery is required. Ask an administrator to restart Deploy Manager to complete recovery, then reload this page. Do not clear caches again before recovery.`
				: cleared
					? 'Storage was cleared, but the sizes could not be refreshed. Try refreshing the sizes again.'
					: serverErrorCode(cause) === 'service.unavailable'
						? 'Could not clear repository storage. Try again shortly.'
						: 'Could not clear repository storage. Try again.';
		} finally {
			if (cacheReadController === readController) {
				cacheReadController = undefined;
				cacheRecreateBusy = false;
				if (cacheRecreateError) {
					await tick();
					document
						.querySelector<HTMLButtonElement>('#cache-recreate-dialog button:enabled')
						?.focus();
				}
			}
		}
	}
	function openCacheRecreateConfirmation(project: Project) {
		cacheRecreateTrigger =
			document.activeElement instanceof HTMLButtonElement ? document.activeElement : undefined;
		cacheRecreateTriggerProject = project.id;
		cacheRecreateConfirmation = project.id;
		if (cacheClearedProject !== project.id) {
			cacheRecreateError = '';
			cacheRecreateNotice = '';
		}
	}
	function closeCacheRecreateConfirmation(restoreFocus = true) {
		cacheRecreateConfirmation = '';
		const trigger = cacheRecreateTrigger;
		const projectId = cacheRecreateTriggerProject;
		cacheRecreateTrigger = undefined;
		cacheRecreateTriggerProject = '';
		if (restoreFocus)
			void tick().then(() => {
				if (cacheRecoveryRequired) {
					document.getElementById('cache-recreate-error')?.focus();
					return;
				}
				const target = trigger?.isConnected
					? trigger
					: document.querySelector<HTMLButtonElement>(
							`[data-cache-recreate-trigger="${CSS.escape(projectId)}"]`
						);
				target?.focus();
			});
	}
	function loadDetail() {
		projectReadController?.abort();
		cacheReadController?.abort();
		refreshController?.abort();
		actionController?.abort();
		actionController = undefined;
		refreshController = undefined;
		busy = false;
		deploymentCount = null;
		checkingDeletion = cleanupPending = assigning = false;
		refreshWarning = keyError = keyNotice = projectDeleteConfirmation = '';
		lfsError = lfsNotice = '';
		lfsLoading = true;
		lfsInternalConfirmation = false;
		lfsSelectionVersion++;
		lfsReview = null;
		lfsLoadVersion++;
		loading = true;
		missing = false;
		error = '';
		projectsReadError = '';
		keysReadError = '';
		refsReadError = '';
		projects = [];
		dirtyKeyAssignments.clear();
		keyAssignments = {};
		refs = {};
		search = '';
		lfsBusy = false;
		closeCacheRecreateConfirmation(false);
		cacheRecoveryRequired = false;
		cacheRecreateError = '';
		cacheRecreateNotice = '';
		cacheClearedProject = '';
	}
	let subscribedProject: string | undefined;
	afterNavigate(() => {
		projectDeleteConfirmation = '';
		closeCacheRecreateConfirmation(false);
		lfsInternalConfirmation = false;
		lfsReview = null;
		if (subscribedProject === selected) return;
		subscribedProject = selected;
		for (const dispose of resourceDisposers) dispose();
		resourceDisposers = [];
		loadDetail();
		const id = selected;
		resourceDisposers.push(
			sdk.resources.subscribe({
				identity: { kind: 'projects' },
				read: () => sdk.projects.list().then((result) => result.data),
				onValue: (items, cause) => {
					if (selected !== id) return;
					if (cause) {
						projectsReadError = cause instanceof Error ? cause.message : 'Could not load projects.';
						loading = false;
						return;
					}
					const fetched = items?.find((item) => item.id === id)?.lastFetched;
					if (fetched && fetched !== project?.lastFetched) refreshWarning = '';
					projects = items ?? [];
					for (const item of projects) {
						if (!dirtyKeyAssignments.has(item.id)) keyAssignments[item.id] = item.keyId ?? '';
					}
					missing = !projects.some((item) => item.id === id);
					projectsReadError = '';
					loading = false;
				}
			}),
			sdk.resources.subscribe({
				identity: { kind: 'repository_keys' },
				read: () => sdk.repositoryKeys.list().then((result) => result.data),
				onValue: (keys, cause) => {
					if (selected !== id) return;
					if (cause) {
						keysReadError =
							cause instanceof Error ? cause.message : 'Could not load repository keys.';
						return;
					}
					repositoryKeys = keys ?? [];
					keysReadError = '';
				}
			}),
			sdk.resources.subscribe({
				identity: { kind: 'refs', projectId: id },
				read: () => sdk.projects.refs(id).then((result) => result.data),
				onValue: (cachedRefs, cause) => {
					if (selected !== id) return;
					if (cause) {
						refsReadError =
							cause instanceof Error ? cause.message : 'Could not load branches and tags.';
						return;
					}
					refs[id] = cachedRefs ?? [];
					refsReadError = '';
				}
			}),
			sdk.resources.subscribe({
				identity: { kind: 'lfs_settings', projectId: id },
				read: () => sdk.lfs.settings(id).then((result) => result.data),
				onValue: (result, cause) => {
					if (selected !== id) return;
					if (cause) {
						lfsError = cause instanceof Error ? cause.message : 'Could not load LFS settings.';
						lfsLoading = false;
						return;
					}
					lfsEndpoint = result!.settings.endpoint;
					lfsOrigins = result!.settings.objectOrigins.join('\n');
					lfsAllowInternal = result!.settings.allowInternal;
					lfsSuggestedEndpoint = result!.suggestedEndpoint;
					lfsLoading = false;
				}
			})
		);
	});
	onDestroy(() => {
		for (const dispose of resourceDisposers) dispose();
		projectReadController?.abort();
		cacheReadController?.abort();
		refreshController?.abort();
		actionController?.abort();
		actionController = undefined;
	});
</script>

<svelte:head><title>{project?.name ?? 'Project'} · Deploy Manager</title></svelte:head>
<main>
	<nav aria-label="Breadcrumb">
		<a href="/dashboard/projects">Projects</a>
		<ChevronRight size={14} />
		<span aria-current="page">Project {section.toLowerCase()}</span>
	</nav>
	{#if loading}
		<h1>Loading project…</h1>
	{:else if missing}
		<h1>{cleanupPending ? 'Project deleted' : 'Project not found'}</h1>
		{#if !cleanupPending}<p>This project may have been deleted.</p>{/if}
	{:else if project}
		<header>
			<div class="mark"><GitFork size={25} /></div>
			<div>
				<h1>{project.name}</h1>
				<code>{project.url}</code>
			</div>
		</header>
	{:else}
		<h1>Project unavailable</h1>
	{/if}
	{#if error}<p role="alert">{error}</p>{/if}
	{#if projectsReadError || cleanupPending}
		{#if projectsReadError}<p role="alert">{projectsReadError}</p>{/if}
		<button onclick={loadProjects} disabled={busy}>Refresh project status</button>
	{/if}
	{#if !loading && !missing && project && !cleanupPending}
		<nav class="sections" aria-label="Project sections" data-sveltekit-keepfocus>
			{#each sections as name (name)}
				<a
					href={page.url.pathname + (name === 'Overview' ? '' : `?tab=${name.toLowerCase()}`)}
					aria-current={section === name ? 'page' : undefined}>{name}</a
				>
			{/each}
		</nav>
		{#key selected}
			<Deployments projectId={selected} {section} onCount={(count) => (deploymentCount = count)} />
		{/key}
		{#if section === 'Overview'}
			<section class="panel" aria-labelledby="refs-heading">
				<div class="row">
					<div>
						<h2 id="refs-heading">Branches and tags</h2>
						<p>
							Last successful fetch:
							{#if project.lastFetched}
								<time datetime={project.lastFetched}
									>{new Date(project.lastFetched).toLocaleString()}</time
								>
							{:else}Never{/if}
						</p>
					</div>
					<button
						aria-label="Refresh project branches and tags"
						onclick={() => project && refresh(project)}
						disabled={busy || assigning}
						><RefreshCw size={16} />{busy && !projectDeleteConfirmation
							? 'Refreshing…'
							: 'Refresh'}</button
					>
				</div>
				{#if refreshWarning || project.warning}
					<p role="alert" class="warning">
						{refreshWarning || project.warning}
						{#if refs[selected]?.length}Your current branches and tags are still shown.{/if}
					</p>
				{/if}
				{#if refsReadError}<p role="alert">{refsReadError}</p>{/if}
				<label class="search">
					<Search size={16} />
					<input
						type="search"
						aria-label="Search branches and tags"
						placeholder="Search branches and tags"
						bind:value={search}
					/>
				</label>
				<ul>
					{#each visibleRefs as ref (`${ref.kind}/${ref.name}`)}
						<li>
							<span class="kind">{ref.kind}</span><strong>{ref.name}</strong><code
								>{ref.commit}</code
							>
						</li>
					{:else}
						{#if refs[selected]}<li>
								{refs[selected].length ? 'No matching refs.' : 'No cached branches or tags.'}
							</li>
						{:else if !refsReadError}<li>Loading branches and tags…</li>{/if}
					{/each}
				</ul>
			</section>
		{:else if section === 'Webhooks'}
			<div class="columns hooks">
				{#key selected}
					{#each ['github', 'gitea'] as const as provider (provider)}
						<WebhookSetup projectId={selected} projectName={project.name} {provider} />
					{/each}
				{/key}
			</div>
		{:else if section === 'Settings'}
			<div class="columns">
				<div class="stack">
					{#if project.url.startsWith('ssh://')}
						<section class="panel">
							<h2>Repository access</h2>
							<p>Assigned key: <strong>{assignedKey?.name ?? project.keyId ?? 'None'}</strong></p>
							{#if keysReadError}<p role="alert">{keysReadError}</p>{/if}
							{#if keyError}<p role="alert">{keyError}</p>{/if}
							{#if keyNotice}<p role="status">{keyNotice}</p>{/if}
							<div class="row">
								<select
									aria-label="SSH key"
									bind:value={keyAssignments[project.id]}
									onchange={() => dirtyKeyAssignments.add(selected)}
								>
									<option value="">Choose a key</option>
									{#each repositoryKeys as key (key.id)}<option value={key.id}>{key.name}</option
										>{/each}
								</select>
								<button
									onclick={() => project && assignKey(project)}
									disabled={busy || assigning || !keyAssignments[selected]}>Change SSH key</button
								>
							</div>
							<div class="row">
								<a href="/dashboard/keys">Manage repository keys</a>
								<a href="/dashboard/ssh-hosts">Review SSH host warnings</a>
							</div>
						</section>
					{/if}
					<section class="panel" aria-labelledby="storage-heading">
						<div class="row">
							<h2 id="storage-heading">Repository storage</h2>
							<a href="/dashboard/storage">View storage</a>
						</div>
						<p class="mt-2 text-sm text-(--muted)">
							Git cache: {formatBytes(project?.gitCacheBytes ?? 0)} · LFS cache: {formatBytes(
								project?.lfsCacheBytes ?? 0
							)}
						</p>
						{#if cacheRecreateError && cacheRecreateConfirmation !== project?.id}<p
								id="cache-recreate-error"
								tabindex="-1"
								role="alert"
								class="feedback error"
							>
								{cacheRecreateError}
							</p>{/if}
						{#if cacheRecreateNotice}<p role="status" class="mt-2 text-sm">
								{cacheRecreateNotice}
							</p>{/if}
						{#if cacheRecreateConfirmation === project?.id}
							<dialog
								id="cache-recreate-dialog"
								{@attach cacheRecreateModal}
								class="app-modal"
								aria-labelledby="cache-recreate-title"
								aria-describedby="cache-recreate-warning"
							>
								<h2 id="cache-recreate-title" class="wrap-anywhere">
									{cacheClearedProject === project?.id
										? 'Repository storage cleared'
										: 'Confirm clearing repository storage'} for {project.name}
								</h2>
								{#if cacheClearedProject === project?.id}
									<p id="cache-recreate-warning" class="mt-2 text-sm">
										Live files stay in place. Showing last measured sizes.
									</p>
								{:else}
									<p id="cache-recreate-warning" role="alert" class="feedback warning">
										This clears both Git and Git LFS caches without immediately fetching them again.
										Live files stay in place. You may permanently lose commits no longer reachable
										from a branch or tag, plus Git LFS files the server can no longer provide. You
										may lose the ability to redeploy or roll back releases that need them.
									</p>
								{/if}
								{#if cacheRecreateError}<p role="alert" class="feedback error">
										{cacheRecreateError}
									</p>{/if}
								<div class="mt-4 flex flex-wrap justify-end gap-2">
									<button
										id="cache-recreate-confirm"
										class={{ danger: cacheClearedProject !== project.id }}
										onclick={() => project && recreateCache(project)}
										disabled={cacheRecoveryRequired || cacheRecreateBusy || !project}
										>{cacheClearedProject === project?.id ? 'Refresh sizes' : 'Clear cache'}</button
									>
									<button
										onclick={() => closeCacheRecreateConfirmation()}
										disabled={cacheRecreateBusy}
										>{cacheRecoveryRequired || cacheClearedProject === project?.id
											? 'Close'
											: 'Cancel'}</button
									>
								</div>
							</dialog>
						{:else}
							<button
								id="cache-recreate-trigger"
								data-cache-recreate-trigger={project?.id ?? ''}
								class="mt-2"
								onclick={() => project && openCacheRecreateConfirmation(project)}
								disabled={cacheRecoveryRequired || cacheRecreateBusy || !project}
								>Clear cache…</button
							>
						{/if}
					</section>
				</div>
				<section class="panel">
					<h2>Git LFS destinations</h2>
					<p class="mt-2">
						These destinations apply to all deployments in this project. Saving does not publish a
						release. Verify each HTTPS destination independently before saving.
					</p>
					{#if lfsLoading}
						<p role="status">Loading settings…</p>
					{:else}
						{#if lfsError}<p role="alert">{lfsError}</p>{/if}
						{#if lfsNotice}<p role="status">{lfsNotice}</p>{/if}
						<form class="mt-4 grid gap-4 text-sm" onsubmit={reviewLfsSettings}>
							<label class="grid gap-1 font-medium" for="lfs-endpoint"
								>LFS server URL
								<input
									id="lfs-endpoint"
									class="mono"
									disabled={lfsBusy}
									oninput={resetLfsVerification}
									bind:value={lfsEndpoint}
									placeholder="https://lfs.example.com/owner/repository.git/info/lfs"
								/>
							</label>
							{#if lfsSuggestedEndpoint}
								<div class="grid gap-2 rounded-(--control-radius) bg-(--faint) p-3">
									<p>Suggestion (not approved): <code>{lfsSuggestedEndpoint}</code></p>
									<button
										type="button"
										disabled={lfsBusy}
										onclick={() => {
											resetLfsVerification();
											lfsEndpoint = lfsSuggestedEndpoint;
										}}>Use suggestion</button
									>
								</div>
							{/if}
							<label class="grid gap-1 font-medium" for="lfs-origins"
								>Object download origins
								<textarea
									id="lfs-origins"
									class="mono py-2"
									rows="4"
									disabled={lfsBusy}
									oninput={resetLfsVerification}
									bind:value={lfsOrigins}
									placeholder="https://objects.example.com"
									aria-describedby="lfs-origins-note"></textarea>
							</label>
							<p id="lfs-origins-note" class="-mt-3">
								Enter one exact HTTPS origin per line, such as https://objects.example.com:8443. Do
								not include paths or credentials.
							</p>
							<label class="flex items-start gap-2">
								<input
									type="checkbox"
									class="mt-1"
									disabled={lfsBusy}
									onchange={resetLfsVerification}
									bind:checked={lfsAllowInternal}
								/>
								<span>Allow downloads from internal network addresses</span>
							</label>
							{#if lfsAllowInternal}
								<label
									class="flex items-start gap-2 rounded-(--control-radius) bg-(--gold) p-3 text-(--warn)"
								>
									<input
										type="checkbox"
										class="mt-1"
										disabled={lfsBusy}
										bind:checked={lfsInternalConfirmation}
									/>
									<span
										>I independently verified the internal destinations and intend to allow them.</span
									>
								</label>
							{/if}
							<button
								disabled={lfsBusy || !project || (lfsAllowInternal && !lfsInternalConfirmation)}
								>Save LFS settings</button
							>
						</form>
						{#if lfsReview && lfsReview.projectId === selected}
							{@const payload = lfsReview.payload}
							<ReviewDialog
								title={`Save these LFS destinations for “${lfsReview.projectName}”?`}
								confirmLabel="Save LFS settings"
								disabled={lfsBusy}
								oncancel={() => (lfsReview = null)}
								onconfirm={saveLfsSettings}
							>
								<dl class="grid gap-1">
									<dt class="font-medium">LFS server URL</dt>
									<dd><code>{payload.endpoint || 'None'}</code></dd>
									<dt class="mt-2 font-medium">Object download origins</dt>
									<dd>
										<code class="whitespace-pre-wrap"
											>{payload.objectOrigins.join('\n') || 'None'}</code
										>
									</dd>
									<dt class="mt-2 font-medium">Internal network addresses</dt>
									<dd>{payload.allowInternal ? 'Allowed' : 'Blocked'}</dd>
								</dl>
								<div class="rounded-(--control-radius) bg-(--gold) p-3 text-(--warn)">
									Only continue if you independently verified each destination.
									{#if payload.allowInternal}This allows downloads from internal network addresses.{/if}
								</div>
							</ReviewDialog>
						{/if}
					{/if}
				</section>
			</div>
			<section class="panel row">
				{#if deploymentCount === null}
					<p>Deployment count unavailable. Check deployments before deleting this project.</p>
				{:else if deploymentCount > 0}
					<p>Projects with deployments cannot be deleted. Remove all deployments first.</p>
				{:else}
					<p>Deleting this project permanently removes its settings and repository cache.</p>
				{/if}
				<button
					class="danger"
					onclick={() => (projectDeleteConfirmation = selected)}
					disabled={busy || assigning || checkingDeletion || deploymentCount !== 0}
					>Delete project</button
				>
				{#if projectDeleteConfirmation === selected}
					<dialog
						class="app-modal"
						{@attach deleteModal}
						aria-label="Confirm project deletion"
						aria-describedby="delete-message"
					>
						<h2>Delete “{project.name}”?</h2>
						<code>{project.url}</code>
						<p id="delete-message">
							This permanently removes the project and its cache. Projects with deployments cannot
							be deleted.
						</p>
						<div class="row">
							<button
								id="cancel-delete"
								onclick={() => (projectDeleteConfirmation = '')}
								disabled={busy}>Cancel</button
							>
							<button
								class="danger"
								onclick={() => project && deleteProject(project)}
								disabled={busy || deploymentCount !== 0}>Confirm delete</button
							>
						</div>
					</dialog>
				{/if}
			</section>
		{/if}
	{/if}
</main>

<style>
	main,
	.stack,
	.columns {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 20px;
		align-items: start;
	}
	@media (min-width: 920px) {
		.columns {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	nav,
	header,
	.row,
	.search,
	li,
	button {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	nav,
	p,
	code,
	li {
		color: var(--muted);
		font-size: 13px;
	}
	header {
		gap: 16px;
	}
	.sections {
		flex-wrap: wrap;
		border-bottom: 1px solid var(--line);
	}
	.sections a {
		padding: 10px 12px;
		color: var(--muted);
		font-weight: 600;
		border-bottom: 3px solid transparent;
	}
	.sections a[aria-current] {
		color: var(--accent);
		border-color: currentColor;
	}
	.sections a:focus-visible {
		outline: 3px solid var(--accent);
		outline-offset: 2px;
	}
	.mark {
		flex: none;
		display: grid;
		place-items: center;
		width: 52px;
		height: 52px;
		border-radius: var(--card-radius);
		background: var(--soft);
		color: var(--accent);
	}
	.row,
	li {
		flex-wrap: wrap;
		justify-content: space-between;
	}
	a {
		color: var(--accent);
		font-size: 14px;
	}
	a:hover {
		text-decoration: underline;
	}
	.panel,
	.hooks > :global(section),
	dialog.app-modal {
		min-width: 0;
		background: var(--paper);
		border: 1px solid var(--line);
		border-radius: var(--card-radius);
		padding: 20px;
		box-shadow: var(--shadow);
	}
	dialog.app-modal {
		width: min(100% - 32px, 32rem);
		border-radius: 16px;
	}
	dialog p,
	.panel > .row,
	.search {
		margin-top: 12px;
	}
	.panel > .row:first-child {
		margin-top: 0;
	}
	button,
	select,
	.search,
	#lfs-endpoint,
	#lfs-origins {
		border: 1px solid var(--line);
		background: var(--paper);
		color: var(--fg);
		border-radius: var(--control-radius);
		min-height: 40px;
		padding-inline: 12px;
		min-width: 0;
		max-width: 100%;
		font-size: 14px;
	}
	button {
		font-weight: 500;
		justify-content: center;
		width: fit-content;
	}
	button:hover:enabled {
		background: var(--faint);
	}
	button:disabled {
		opacity: 0.6;
	}
	button.danger {
		color: var(--err);
		background: var(--rose);
	}
	form > button,
	#cache-recreate-confirm:not(.danger) {
		background: var(--primary);
		color: white;
	}
	form > button:hover:enabled,
	#cache-recreate-confirm:not(.danger):hover:enabled {
		background: var(--primary);
		filter: brightness(1.15);
	}
	select {
		flex: 1 1 160px;
	}
	.search {
		color: var(--muted);
	}
	.search:focus-within {
		outline: 3px solid var(--accent);
		outline-offset: 2px;
	}
	.search input {
		min-width: 0;
		width: 100%;
		color: var(--fg);
		outline: none;
	}
	ul {
		margin-top: 12px;
		max-height: 20rem;
		overflow-y: auto;
	}
	li {
		border-top: 1px solid var(--line);
		padding: 10px 0;
	}
	strong {
		color: var(--fg);
	}
	li strong {
		flex: 1 1 90px;
		font-size: 14px;
	}
	.kind {
		background: var(--faint);
		border-radius: 6px;
		padding: 2px 8px;
	}
	p[role='alert'],
	.warning {
		margin-top: 12px;
		padding: 12px;
		border-radius: 9px;
		background: var(--rose);
		color: var(--err);
	}
	p.warning {
		background: var(--gold);
		color: var(--warn);
	}
	p[role='status'] {
		color: var(--ok);
	}
</style>

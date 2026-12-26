<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import { beforeNavigate } from '$app/navigation';
	import { BrowserSDKError, sdk } from '#lib/sdk/index.js';
	import type { DeploymentHistory, DeploymentHistoryCommit } from '#lib/sdk/deployments.js';

	let {
		deploymentId,
		projectId,
		deploymentName,
		branch,
		paused,
		busy = $bindable(false),
		onqueued
	}: {
		deploymentId: string;
		projectId: string;
		deploymentName: string;
		branch: string;
		paused: boolean;
		busy?: boolean;
		onqueued: () => void | Promise<void>;
	} = $props();
	const uid = $props.id();
	let open = $state(false);
	let search = $state('');
	let history = $state.raw<DeploymentHistory | null>(null);
	let loading = $state(false);
	let historyError = $state('');
	let rollbackError = $state('');
	let queued = $state('');
	let selected = $state.raw<DeploymentHistoryCommit | null>(null);
	let permanent = $state(false);
	let opener: HTMLButtonElement;
	let requestedPage = $state(1);
	let requestedSearch = $state('');
	let requestController: AbortController | null = null;
	let historySubscription: (() => void) | null = null;
	let requestVersion = 0;
	let latestHistoryQuery: {
		deploymentId: string;
		search: string;
		page: number;
		limit: number;
	} | null = null;
	let destroyed = false;
	let historyDeploymentId = $state('');
	const historyLimit = 20;

	function isLatestHistoryQuery(query: NonNullable<typeof latestHistoryQuery>, version: number) {
		return (
			version === requestVersion &&
			latestHistoryQuery?.deploymentId === query.deploymentId &&
			latestHistoryQuery.search === query.search &&
			latestHistoryQuery.page === query.page &&
			latestHistoryQuery.limit === query.limit
		);
	}

	beforeNavigate(() => {
		historySubscription?.();
		historySubscription = null;
		requestController?.abort();
	});

	onDestroy(() => {
		destroyed = true;
		requestController?.abort();
	});

	function loadHistory(page = requestedPage, query = requestedSearch) {
		if (busy) return;
		history = null;
		loading = true;
		historyError = '';
		requestedPage = page;
		requestedSearch = query;
		selected = null;
		rollbackError = '';
		sdk.resources.refresh({
			kind: 'history',
			projectId,
			deploymentId,
			search: query,
			page,
			limit: historyLimit
		});
	}

	function subscribeHistory() {
		const queryIdentity = {
			projectId,
			deploymentId,
			search: requestedSearch,
			page: requestedPage,
			limit: historyLimit
		};
		requestController?.abort();
		const controller = new AbortController();
		requestController = controller;
		const version = ++requestVersion;
		latestHistoryQuery = queryIdentity;
		const dispose = sdk.resources.subscribe({
			identity: { kind: 'history', ...queryIdentity },
			read: async () =>
				(
					await sdk.deployments.history(
						deploymentId,
						{ search: queryIdentity.search, page: queryIdentity.page, limit: queryIdentity.limit },
						controller.signal
					)
				).data,
			onValue: (value, cause) => {
				if (destroyed || controller.signal.aborted || !isLatestHistoryQuery(queryIdentity, version))
					return;
				if (cause || !value) {
					history = null;
					historyError =
						'Could not load commit history. Try again. If the branch has not been fetched yet, refresh branches and tags first.';
				} else {
					history = value;
					historyDeploymentId = deploymentId;
					historyError = '';
				}
				loading = false;
			}
		});
		historySubscription = dispose;
		return () => {
			dispose();
			if (historySubscription === dispose) historySubscription = null;
			controller.abort();
			if (requestController === controller) requestController = null;
		};
	}

	function toggle() {
		open = !open;
		history = null;
		loading = open;
		historyError = '';
		queued = '';
	}

	function choose(commit: DeploymentHistoryCommit, button: HTMLButtonElement) {
		opener = button;
		selected = commit;
		permanent = false;
		rollbackError = '';
		queued = '';
	}

	function showConfirmation(dialog: HTMLDialogElement) {
		dialog.showModal();
		return () => {
			dialog.close();
			void tick().then(() => {
				if (opener.isConnected) opener.focus();
				else document.getElementById(`${uid}-search`)?.focus();
			});
		};
	}

	function submitSearch(event: SubmitEvent) {
		event.preventDefault();
		void loadHistory(1, search.trim());
	}

	async function rollback() {
		if (busy || loading || !selected || historyError) return;
		const commit = selected;
		busy = true;
		rollbackError = '';
		queued = '';
		try {
			const outcome = await sdk.deployments.rollback(deploymentId, {
				commit: commit.id,
				permanent
			});
			if (outcome.code !== 'deployment.rollback_queued') {
				throw new Error(
					'Could not confirm whether rollback was accepted. Check Latest deployment before trying again.'
				);
			}
			const accepted = outcome.data;
			if (!accepted.jobId || accepted.status !== 'queued') {
				throw new Error(
					'Could not confirm the rollback request. Check Latest deployment before trying again.'
				);
			}
			queued = permanent
				? `Permanent rollback to ${commit.shortId} queued. The branch is preserved and automatic deployment is paused now, even if the rollback fails. Follow progress in Latest deployment.`
				: `Rollback to ${commit.shortId} queued. Follow its progress in Latest deployment.`;
			selected = null;
		} catch (cause) {
			rollbackError =
				cause instanceof BrowserSDKError &&
				(cause.outcome.kind !== 'server' || cause.outcome.status >= 500)
					? 'Could not confirm whether rollback was accepted. Check Latest deployment before trying again.'
					: cause instanceof Error
						? cause.message
						: 'Could not queue rollback.';
		} finally {
			busy = false;
		}
		if (queued) await onqueued();
	}
</script>

<div class="rollback">
	<button
		type="button"
		aria-expanded={open}
		aria-controls={`${uid}-history`}
		onclick={toggle}
		disabled={busy}
	>
		{@render undo()} Rollback
	</button>
	{#if open}
		<section
			id={`${uid}-history`}
			{@attach subscribeHistory}
			aria-label={`Rollback history for ${deploymentName}`}
		>
			<header>
				<h4>Choose a commit</h4>
				<p class="muted">First-parent history of <code>{branch}</code> from the last fetch.</p>
			</header>
			<form onsubmit={submitSearch}>
				<label>
					Search commits
					<input
						type="search"
						id={`${uid}-search`}
						bind:value={search}
						disabled={loading || busy}
					/>
				</label>
				<button disabled={loading || busy}>Search</button>
			</form>
			{#if queued}<p role="status" class="success">{queued}</p>{/if}
			{#if loading}
				<p role="status" class="muted">Loading commits…</p>
			{:else if historyError}
				<p role="alert">{historyError}</p>
				<button type="button" onclick={() => loadHistory()} disabled={busy}>Retry history</button>
			{:else if history && historyDeploymentId === deploymentId}
				{#if requestedSearch}
					<p class="muted">Results for “{requestedSearch}”</p>
				{/if}
				<ul>
					{#each history.commits as commit (commit.id)}
						<li>
							<div>
								<p>{commit.subject}</p>
								<p class="muted">
									<code title={commit.id}>{commit.shortId}</code> · {commit.author} ·
									<time datetime={commit.date}>{new Date(commit.date).toLocaleString()}</time>
								</p>
							</div>
							<button
								type="button"
								aria-label={`Roll back to ${commit.shortId}`}
								aria-haspopup="dialog"
								onclick={(event) => choose(commit, event.currentTarget)}
								disabled={busy}
							>
								{@render undo()} Roll back
							</button>
						</li>
					{:else}
						<li class="muted">
							{requestedSearch
								? 'No commits match your search. Try a different search.'
								: 'No commits in the cached history. Refresh branches and tags, then search again.'}
						</li>
					{/each}
				</ul>
				<nav aria-label={`Commit history pages for ${deploymentName}`}>
					<button
						type="button"
						onclick={() => loadHistory(history!.page - 1)}
						disabled={busy || history.page <= 1}>Previous</button
					>
					<span>Page {history.page}</span>
					<button
						type="button"
						onclick={() => loadHistory(history!.page + 1)}
						disabled={busy || !history.hasMore}>Next</button
					>
				</nav>
			{/if}
			{#if selected}
				<dialog
					{@attach showConfirmation}
					aria-labelledby={`${uid}-title`}
					oncancel={(event) => {
						event.preventDefault();
						if (!busy) selected = null;
					}}
				>
					<h2 id={`${uid}-title`}>Roll back “{deploymentName}”?</h2>
					<p class="target">
						{selected.subject}
						<code>{selected.id}</code>
					</p>
					<p>
						The configured branch stays <code>{branch}</code>. Rollback replaces any pending
						deployment.
					</p>
					<fieldset disabled={busy}>
						<legend>After rollback</legend>
						<label>
							<input
								type="radio"
								name={`${uid}-rollback-type`}
								bind:group={permanent}
								value={false}
							/>
							<span>
								<strong>Temporary rollback</strong>
								{paused
									? 'Automatic deployments stay paused. Deploy or Resume can replace this version.'
									: 'Automatic deployments stay on. A later Deploy or push can replace this version.'}
							</span>
						</label>
						<label>
							<input
								type="radio"
								name={`${uid}-rollback-type`}
								bind:group={permanent}
								value={true}
							/>
							<span>
								<strong>Permanent rollback</strong>
								Automatic deployments pause when the request is accepted and stay paused until you resume.
								The pause remains even if the rollback fails.
							</span>
						</label>
					</fieldset>
					<p class="warning">
						Rollback fails if the branch can’t be fetched, the commit is no longer an ancestor, or
						required Git objects or LFS files are unavailable. Failure leaves live files unchanged.
					</p>
					{#if rollbackError || historyError}
						<p role="alert">{rollbackError || historyError}</p>
					{/if}
					<footer>
						<button type="button" onclick={() => (selected = null)} disabled={busy}>Cancel</button>
						<button
							type="button"
							class="primary"
							onclick={rollback}
							disabled={busy || !!historyError}
						>
							Confirm {permanent ? 'permanent' : 'temporary'} rollback
						</button>
					</footer>
				</dialog>
			{/if}
		</section>
	{/if}
</div>

{#snippet undo()}
	<svg
		aria-hidden="true"
		width="16"
		height="16"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		stroke-width="2"
		stroke-linecap="round"
		stroke-linejoin="round"
	>
		<path d="M3 4v6h6M3 10a9 9 0 1 1 2 8" />
	</svg>
{/snippet}

<style>
	.rollback {
		min-width: 0;
		font-size: 14px;
		overflow-wrap: anywhere;
	}

	section,
	dialog[open],
	fieldset,
	form label {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 12px;
	}

	section {
		margin-top: 12px;
		border-top: 1px solid var(--line);
		padding-top: 16px;
	}

	h4 {
		font-size: 16px;
		font-weight: 700;
	}

	.muted {
		color: var(--muted);
		font-size: 13px;
	}

	form,
	li,
	nav,
	footer,
	fieldset label {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 10px;
	}

	form {
		align-items: end;
	}

	form label,
	li div {
		flex: 1 1 12rem;
		min-width: 0;
		gap: 5px;
	}

	button,
	input[type='search'],
	fieldset label {
		min-height: 36px;
		border: 1px solid var(--line);
		border-radius: var(--control-radius);
		background: var(--paper);
		padding: 6px 12px;
		box-shadow: var(--shadow);
	}

	button {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 7px;
		justify-self: start;
		font-weight: 600;
	}

	button:enabled:hover {
		background: var(--faint);
	}

	button:disabled {
		opacity: 0.55;
	}

	button.primary {
		background: var(--primary);
		border-color: var(--primary);
		color: white;
	}

	button.primary:enabled:hover {
		background: color-mix(in srgb, var(--primary), black 12%);
	}

	li {
		padding: 12px 0;
		border-top: 1px solid var(--line);
	}

	ul {
		border-bottom: 1px solid var(--line);
	}

	nav {
		justify-content: space-between;
	}

	dialog {
		width: min(32rem, 94vw);
		max-height: 92dvh;
		margin: auto;
		padding: clamp(16px, 4vw, 24px);
		border: 1px solid var(--line);
		border-radius: var(--card-radius);
		overscroll-behavior: contain;
	}

	dialog::backdrop {
		background: rgb(8 19 16 / 48%);
	}

	.target,
	.warning,
	.success,
	[role='alert'] {
		padding: 10px 12px;
		border-radius: var(--control-radius);
		background: var(--faint);
	}

	.target code,
	strong {
		display: block;
	}

	.target code {
		color: var(--accent);
	}

	fieldset {
		min-width: 0;
		gap: 8px;
	}

	legend {
		font-weight: 700;
		margin-bottom: 6px;
	}

	fieldset label {
		flex-wrap: nowrap;
		align-items: start;
		cursor: pointer;
		padding-block: 10px;
	}

	fieldset label:has(:checked) {
		background: var(--soft);
		border-color: var(--accent);
	}

	input[type='radio'] {
		flex: none;
		margin-top: 4px;
		accent-color: var(--accent);
	}

	.warning {
		background: var(--gold);
		color: var(--warn);
	}

	.success {
		background: var(--soft);
		color: var(--ok);
	}

	[role='alert'] {
		background: var(--rose);
		color: var(--err);
	}

	footer {
		justify-content: end;
	}
</style>

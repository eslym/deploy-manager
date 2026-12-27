<script lang="ts">
	import { onMount } from 'svelte';
	import { FileText } from '@lucide/svelte';
	import { jobFailed } from '#lib/job-presentation.js';
	import { sdk, serverErrorCode } from '#lib/sdk/index.js';
	import {
		isJobStatus,
		jobResults as results,
		type ActivityJob,
		type JobStatus
	} from '#lib/sdk/deployments.js';
	import type { Project } from '#lib/sdk/projects.js';
	import type { Deployment } from '#lib/sdk/deployments.js';

	let { projectId, deployments }: { projectId?: string; deployments?: Deployment[] } = $props();
	let byId = $derived(new Map(deployments?.map((item) => [item.id, item])));

	const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
	let projects = $state.raw<Project[]>([]);
	let projectError = $state(false);
	let project = $state('');
	let result = $state<JobStatus | ''>('');
	let jobs = $state.raw<ActivityJob[]>([]);
	let cursor = $state<string>();
	let loading = $state(false);
	let failure = $state('');
	let retryMore = $state(false);
	let selectedId = $state<string>();
	let selected = $derived(jobs.find((job) => job.id === selectedId));
	let log = $state<string>();
	let logError = $state('');
	let detail: AbortController | undefined;
	let logRefreshQueued = false;
	let feed: AbortController | undefined;
	let dirty = false;

	function closeLog() {
		detail?.abort();
		detail = undefined;
		logRefreshQueued = false;
		selectedId = undefined;
		log = undefined;
		logError = '';
	}

	async function inspect(id: string) {
		if (selectedId !== id) closeLog();
		else if (detail) {
			logRefreshQueued = true;
			return;
		}
		selectedId = id;
		logError = '';
		detail = new AbortController();
		const { signal } = detail;
		try {
			const response = await sdk.activity.log(id, signal);
			if (!signal.aborted) log = response.data.log;
		} catch (error) {
			if (!signal.aborted) {
				log = undefined;
				logError =
					serverErrorCode(error) === 'job.not_found'
						? 'This job is no longer available.'
						: 'Could not load the job log.';
			}
		} finally {
			if (!signal.aborted) {
				detail = undefined;
				if (logRefreshQueued) {
					logRefreshQueued = false;
					void inspect(id);
				}
			}
		}
	}

	async function load(more = false) {
		if (loading) {
			dirty = true;
			return;
		}
		loading = true;
		feed = new AbortController();
		const { signal } = feed;
		try {
			// Rebuild the visible window from the head on invalidation so status
			// changes across page boundaries cannot duplicate or skip rows.
			let next = more ? cursor : undefined;
			const rows = more ? [...jobs] : [];
			const pages = more ? 1 : Math.max(1, Math.ceil(jobs.length / 25));
			for (let i = 0; i < pages; i++) {
				const { data } = await sdk.activity.list(
					{ project: projectId ?? project, result, cursor: next },
					signal
				);
				if (signal.aborted) return;
				rows.push(...data.jobs);
				next = data.nextCursor;
				if (!next) break;
			}
			if (selectedId) {
				const current = rows.find((job) => job.id === selectedId);
				// Only the detail endpoint can distinguish displacement from expiry.
				if (
					!current ||
					current.updatedAt !== selected?.updatedAt ||
					current.status !== selected?.status
				) {
					void inspect(selectedId);
				}
			}
			jobs = rows;
			cursor = next;
			if (more || !retryMore || !next) {
				failure = '';
				retryMore = false;
			}
		} catch {
			if (!signal.aborted) {
				retryMore = more;
				failure = more ? 'Could not load more jobs.' : 'Could not load activity.';
			}
		} finally {
			if (!signal.aborted) {
				loading = false;
				if (dirty) {
					dirty = false;
					void load();
				}
			}
		}
	}

	function filter(projectId: string, status: JobStatus | '') {
		feed?.abort();
		closeLog();
		loading = dirty = false;
		failure = '';
		retryMore = false;
		project = projectId;
		result = status;
		jobs = [];
		cursor = undefined;
		void load();
	}

	onMount(() => {
		const stopProjects = projectId
			? undefined
			: sdk.resources.subscribe({
					identity: { kind: 'projects' },
					read: async () => (await sdk.projects.list()).data,
					onValue(value) {
						projectError = !value;
						if (value) projects = value;
					}
				});
		const stopEvents = sdk.events.subscribe((resources) => {
			if (
				!resources ||
				resources.some(({ kind }) => ['jobs', 'deployments', 'projects'].includes(kind))
			) {
				void load();
			}
		});
		void load();
		return () => {
			stopProjects?.();
			stopEvents();
			feed?.abort();
			closeLog();
		};
	});
</script>

{#if !projectId}
	<div class="filters">
		<select
			aria-label="Project"
			value={project}
			onchange={(e) => filter(e.currentTarget.value, result)}
		>
			<option value="">All projects</option>
			{#if project && !projects.some((item) => item.id === project)}
				<option value={project}>Removed project</option>
			{/if}
			{#each projects as item (item.id)}
				<option value={item.id}>{item.name}</option>
			{/each}
		</select>
		<select
			aria-label="Result"
			value={result}
			onchange={(e) => {
				const value = e.currentTarget.value;
				if (value === '' || isJobStatus(value)) filter(project, value);
			}}
		>
			<option value="">All results</option>
			{#each Object.entries(results) as [status, label] (status)}
				<option value={status}>{label}</option>
			{/each}
		</select>
		<button onclick={() => filter('', '')}>Reset filters</button>
	</div>
	{#if projectError}
		<p role="alert">
			Could not load projects. <button onclick={() => sdk.resources.refresh({ kind: 'projects' })}
				>Retry</button
			>
		</p>
	{/if}
{/if}
{#if failure}
	<p role="alert">
		{failure} <button disabled={loading} onclick={() => load(retryMore)}>Retry</button>
	</p>
{/if}
{#snippet jobLog(id: string)}
	{#if logError}
		<p role="alert">{logError} <button onclick={() => inspect(id)}>Retry</button></p>
	{:else if log === undefined}
		<p role="status">Loading log…</p>
	{:else}
		<pre>{log || 'No log output yet.'}</pre>
	{/if}
{/snippet}

{#if jobs.length}
	<ol aria-label="Activity">
		{#each jobs as job (job.id)}
			<li>
				<div class="row">
					<div>
						{#if !projectId}<strong>{job.projectName}</strong> /{/if}
						<a
							href={`/dashboard/projects/${encodeURIComponent(job.projectId)}/deployments/${encodeURIComponent(job.deploymentId)}`}
							>{job.deploymentName}</a
						>
						<time datetime={job.createdAt}>{date.format(new Date(job.createdAt))}</time>
					</div>
					{#if projectId}
						{@const deployment = byId.get(job.deploymentId)}
						<div>
							<div>Job commit: <code>{job.commit || 'Not resolved'}</code></div>
							{#if deployment?.liveCommit}
								Live commit: <code>{deployment.liveCommit}</code>
							{:else if deployment}
								No live release
							{:else}
								Live release unavailable
							{/if}
						</div>
					{:else}
						<code>{job.commit}</code>
					{/if}
					<span data-result={job.status} class={{ failed: jobFailed(job.status) }}
						>{results[job.status]}</span
					>
					<button
						aria-expanded={selectedId === job.id}
						onclick={() => (selectedId === job.id ? closeLog() : inspect(job.id))}
					>
						<FileText size={16} aria-hidden="true" />{selectedId === job.id
							? 'Hide log'
							: 'View log'}
					</button>
				</div>
				{#if selectedId === job.id}
					{@render jobLog(job.id)}
				{/if}
			</li>
		{/each}
	</ol>
	{#if cursor}
		<button disabled={loading} onclick={() => load(true)}>Load more</button>
	{/if}
{:else if loading}
	<p role="status">Loading activity…</p>
{:else if !failure}
	<p role="status">
		{projectId
			? 'No deployment activity yet.'
			: project || result
				? 'No matching jobs.'
				: 'No jobs yet.'}
	</p>
{/if}
{#if selectedId && !selected}
	<section aria-label="Selected job log">
		<div class="filters">
			<strong>Selected job log</strong>
			<button onclick={closeLog}><FileText size={16} aria-hidden="true" />Hide log</button>
		</div>
		{@render jobLog(selectedId)}
	</section>
{/if}

<style>
	.filters,
	button {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.filters {
		flex-wrap: wrap;
		margin: 24px 0 16px;
	}
	button,
	select,
	ol,
	p {
		border: 1px solid var(--line);
		border-radius: var(--control-radius);
		background: var(--paper);
	}
	button,
	select {
		max-width: 100%;
		min-height: 40px;
		padding: 8px 12px;
	}
	button:hover,
	select:hover {
		background: var(--faint);
	}
	ol {
		border-radius: var(--card-radius);
		box-shadow: var(--shadow);
		margin-bottom: 16px;
	}
	li,
	p {
		padding: 16px 20px;
		font-size: 14px;
	}
	li + li {
		border-top: 1px solid var(--line);
	}
	.row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 330px) 110px 110px;
		gap: 16px;
		align-items: center;
	}
	a {
		color: var(--accent);
		text-decoration: underline;
		text-underline-offset: 3px;
	}
	time {
		display: block;
		margin-top: 4px;
		font-size: 13px;
	}
	time,
	code {
		color: var(--muted);
	}
	span {
		background: var(--faint);
		border-radius: 20px;
		padding: 4px 10px;
		font-size: 13px;
		justify-self: start;
	}
	[data-result='succeeded'] {
		background: var(--soft);
		color: var(--ok);
	}
	.failed,
	[role='alert'] {
		background: var(--rose);
		color: var(--err);
	}
	[role='alert'] {
		display: flex;
		align-items: center;
		gap: 12px;
		margin-bottom: 12px;
	}
	pre {
		white-space: pre-wrap;
		background: var(--faint);
		padding: 14px;
		margin-top: 12px;
		border-radius: var(--control-radius);
	}
	@media (max-width: 900px) {
		.row {
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 10px;
		}
		.row div,
		code {
			grid-column: 1/-1;
		}
	}
</style>

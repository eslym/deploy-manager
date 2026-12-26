<script lang="ts">
	import { onMount } from 'svelte';
	import { FileText } from '@lucide/svelte';
	import { sdk, serverErrorCode } from '#lib/sdk/index.js';
	import type { ActivityJob } from '#lib/sdk/deployments.js';
	import type { Project } from '#lib/sdk/projects.js';

	const results: Record<string, string> = {
		succeeded: 'Succeeded',
		failed: 'Failed',
		noop: 'No change',
		superseded: 'Superseded',
		running: 'Running',
		queued: 'Queued'
	};
	const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
	let projects = $state.raw<Project[]>([]);
	let projectError = $state(false);
	let project = $state('');
	let result = $state('');
	let jobs = $state.raw<ActivityJob[]>([]);
	let cursor = $state<string>();
	let loading = $state(false);
	let failure = $state('');
	let selected = $state('');
	let log = $state<string>();
	let logError = $state('');
	let detail: AbortController | undefined;
	let feed: AbortController | undefined;
	let dirty = false;

	function closeLog() {
		detail?.abort();
		selected = '';
		log = undefined;
		logError = '';
	}

	async function inspect(id: string) {
		closeLog();
		selected = id;
		detail = new AbortController();
		const { signal } = detail;
		try {
			const response = await sdk.activity.log(id, signal);
			if (!signal.aborted) log = response.data.log;
		} catch (error) {
			if (!signal.aborted) {
				logError =
					serverErrorCode(error) === 'job.not_found'
						? 'This job is no longer available.'
						: 'Could not load the job log.';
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
				const { data } = await sdk.activity.list({ project, result, cursor: next }, signal);
				if (signal.aborted) return;
				rows.push(...data.jobs);
				next = data.nextCursor;
				if (!next) break;
			}
			if (selected) {
				const current = rows.find((job) => job.id === selected);
				const previous = jobs.find((job) => job.id === selected);
				if (!current) closeLog();
				else if (current.updatedAt !== previous?.updatedAt || current.status !== previous.status) {
					void inspect(selected);
				}
			}
			jobs = rows;
			cursor = next;
			failure = '';
		} catch {
			if (!signal.aborted)
				failure = more ? 'Could not load more jobs.' : 'Could not load activity.';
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

	function filter(projectId: string, status: string) {
		feed?.abort();
		closeLog();
		loading = dirty = false;
		failure = '';
		project = projectId;
		result = status;
		jobs = [];
		cursor = undefined;
		void load();
	}

	onMount(() => {
		const stopProjects = sdk.resources.subscribe({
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
			stopProjects();
			stopEvents();
			feed?.abort();
			detail?.abort();
		};
	});
</script>

<svelte:head><title>Activity · Deploy Manager</title></svelte:head>

<main>
	<h1>Activity</h1>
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
			onchange={(e) => filter(project, e.currentTarget.value)}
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
	{#if failure}
		<p role="alert">{failure} <button onclick={() => load()}>Retry</button></p>
	{/if}
	{#if jobs.length}
		<ol aria-label="Activity">
			{#each jobs as job (job.id)}
				<li>
					<div class="row">
						<div>
							<strong>{job.projectName}</strong> /
							<a
								href={`/dashboard/projects/${encodeURIComponent(job.projectId)}/deployments/${encodeURIComponent(job.deploymentId)}`}
								>{job.deploymentName}</a
							>
							<time datetime={job.createdAt}>{date.format(new Date(job.createdAt))}</time>
						</div>
						<code>{job.commit}</code>
						<span data-result={job.status}>{results[job.status] ?? job.status}</span>
						<button
							aria-expanded={selected === job.id}
							onclick={() => (selected === job.id ? closeLog() : inspect(job.id))}
						>
							<FileText size={16} aria-hidden="true" />{selected === job.id
								? 'Hide log'
								: 'View log'}
						</button>
					</div>
					{#if selected === job.id}
						{#if logError}
							<p role="alert">{logError} <button onclick={() => inspect(job.id)}>Retry</button></p>
						{:else if log === undefined}
							<p role="status">Loading log…</p>
						{:else}
							<pre>{log || 'No log output yet.'}</pre>
						{/if}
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
		<p role="status">{project || result ? 'No matching jobs.' : 'No jobs yet.'}</p>
	{/if}
</main>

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
	[data-result='failed'],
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

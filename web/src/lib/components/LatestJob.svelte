<script lang="ts">
	import { onDestroy } from 'svelte';
	import { sdk } from '#lib/sdk/index.js';
	import { jobResults, type DeploymentJob } from '#lib/sdk/deployments.js';
	import { jobHref, jobInterrupted, shortCommit } from '#lib/job-presentation.js';

	let { projectId, deploymentId }: { projectId: string; deploymentId: string } = $props();
	let latest = $state.raw<DeploymentJob | null>();
	let failed = $state(false);
	let unsubscribe: (() => void) | undefined;

	function toggle(open: boolean) {
		unsubscribe?.();
		unsubscribe = undefined;
		latest = undefined;
		failed = false;
		if (!open) return;

		unsubscribe = sdk.resources.subscribe({
			identity: { kind: 'jobs', deploymentId },
			read: () => sdk.deployments.jobs(deploymentId).then((result) => result.data),
			onValue: (jobs, cause) => {
				failed = !!cause;
				latest = jobs?.[0] ?? null;
			}
		});
	}

	onDestroy(() => unsubscribe?.());
</script>

<details ontoggle={(event) => toggle(event.currentTarget.open)}>
	<summary>Latest job</summary>
	<div role="status">
		{#if failed}
			<p>Could not load the latest job. <button onclick={() => toggle(true)}>Retry</button></p>
		{:else if latest === undefined}
			Loading latest job…
		{:else if latest === null}
			No jobs found.
		{:else}
			<p>Job status: {jobResults[latest.status]}</p>
			{#if jobInterrupted(latest)}<p>This job was interrupted.</p>{/if}
			<p>
				Job commit: <code title={latest.commit}>{shortCommit(latest.commit) || 'Not resolved'}</code
				>
			</p>
			<a href={jobHref(projectId, deploymentId, latest.id)}>View log</a>
		{/if}
	</div>
</details>

<style>
	summary,
	a,
	button {
		width: fit-content;
		color: var(--accent);
		font-weight: 600;
		cursor: pointer;
	}

	summary:hover,
	button {
		text-decoration: underline;
	}

	div {
		margin-top: 6px;
		color: var(--fg);
	}
</style>

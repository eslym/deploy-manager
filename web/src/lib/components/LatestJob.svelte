<script lang="ts">
	import { onDestroy } from 'svelte';
	import { sdk } from '#lib/sdk/index.js';
	import type { DeploymentJob } from '#lib/sdk/deployments.js';

	let { deploymentId }: { deploymentId: string } = $props();
	let latest = $state.raw<Pick<DeploymentJob, 'status' | 'commit'> | null>();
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
				const job = jobs?.[0];
				latest = job ? { status: job.status, commit: job.commit } : null;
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
			<p>
				Job status: {latest.status
					.replaceAll('_', ' ')
					.replace(/^./, (letter) => letter.toUpperCase())}
			</p>
			<p>Job commit: <code>{latest.commit || 'Not resolved'}</code></p>
		{/if}
	</div>
</details>

<style>
	summary,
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

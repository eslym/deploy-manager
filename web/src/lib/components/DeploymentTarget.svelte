<script lang="ts">
	import { refKey, targetInput, type Ref } from '#lib/deployment-target.js';
	import type { Deployment } from '#lib/sdk/deployments.js';
	import { GitBranch, Tag, GitCommitHorizontal } from '@lucide/svelte';

	let {
		refs,
		busy,
		selection = $bindable(),
		commit = $bindable(),
		item
	}: {
		refs: Ref[];
		busy: boolean;
		selection: string;
		commit: string;
		item?: Deployment;
	} = $props();
	const icons = { branch: GitBranch, tag: Tag, commit: GitCommitHorizontal };
	let search = $state('');
	let matches = $derived(
		refs.filter((ref) => ref.name.toLowerCase().includes(search.toLowerCase()))
	);
	let target = $derived(targetInput(refs, selection, commit));
</script>

<div class="picker">
	<label>
		Find a branch or tag
		<input
			aria-label={item ? `Search targets for ${item.name}` : undefined}
			placeholder="Search branches and tags"
			bind:value={search}
			disabled={busy}
		/>
	</label>
	<label>
		Branch or tag, or a fixed commit
		<select
			aria-label={item ? `Target for ${item.name}` : 'Branch or tag'}
			bind:value={selection}
			disabled={busy}
			required
		>
			<option value="" disabled>Select a target</option>
			<option value="commit">Commit</option>
			{#if selection && selection !== 'commit' && !matches.some((ref) => refKey(ref) === selection)}
				<option value={selection} disabled={!target}>{selection}</option>
			{/if}
			{#each matches as ref (refKey(ref))}
				<option value={refKey(ref)}>{ref.kind}: {ref.name}</option>
			{/each}
		</select>
	</label>
</div>
{#if !matches.length}
	<p>
		{search
			? 'No matching branches or tags.'
			: 'No cached branches or tags. Refresh to check for updates.'}
	</p>
{/if}
{#if selection === 'commit'}
	<label
		>Full commit ID
		<input
			class="mono"
			bind:value={commit}
			disabled={busy}
			required
			pattern="[0-9a-fA-F]{40}"
			spellcheck="false"
			autocomplete="off"
		/>
	</label>
	{#if !target}<p class={{ invalid: !!commit }}>
			Enter all 40 hexadecimal characters of the commit ID.
		</p>{/if}
{:else if selection && !target}
	<p class="invalid">This reference isn’t in the cache. Refresh or choose another target.</p>
{/if}
{#if target}
	{@const Icon = icons[target.targetKind]}
	<p class="summary">
		<Icon size={16} aria-hidden="true" />
		<span
			>{target.targetKind}: <code>{target.targetName || target.commit}</code>
			{#if target.targetKind === 'branch'}
				{item?.automationPaused
					? 'Automatic deployment stays paused.'
					: 'Matching push webhooks publish updates.'}
			{:else}
				{target.targetKind === 'tag'
					? 'Hard re-deploy resolves the tag again.'
					: 'This commit stays fixed.'}
				{#if item?.automationPaused}Switching to a fixed target removes the branch pause.{/if}
			{/if}
		</span>
	</p>
{/if}

<style>
	.picker {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
		gap: 14px;
	}
	label {
		display: grid;
		gap: 6px;
		min-width: 0;
		font-size: 14px;
		font-weight: 600;
	}
	input,
	select {
		width: 100%;
		min-width: 0;
		border: 1px solid var(--line);
		background: var(--paper);
		border-radius: var(--control-radius);
		min-height: 42px;
		padding: 0 12px;
		font-weight: 400;
	}
	p {
		color: var(--muted);
		font-size: 13px;
	}
	.summary {
		display: flex;
		gap: 8px;
		align-items: baseline;
	}
	code {
		color: var(--fg);
		margin-right: 6px;
	}
	.invalid {
		color: var(--err);
	}
</style>

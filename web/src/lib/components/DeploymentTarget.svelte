<script lang="ts">
	import './deployment.css';
	import { refKey, targetInput, type Ref } from '#lib/deployment-target.js';
	import type { Deployment } from '#lib/sdk/deployments.js';
	import { targetIcons } from '#lib/target-icons.js';

	let {
		refs,
		loaded,
		error,
		lastFetched,
		refresh,
		busy,
		selection = $bindable(),
		commit = $bindable(),
		item
	}: {
		refs: Ref[];
		loaded: boolean;
		error: string;
		lastFetched: string | null;
		refresh: () => void;
		busy: boolean;
		selection: string;
		commit: string;
		item?: Deployment;
	} = $props();
	let search = $state('');
	let matches = $derived(
		refs.filter((ref) => ref.name.toLowerCase().includes(search.toLowerCase()))
	);
	let target = $derived(targetInput(refs, selection, commit));
</script>

<div class="flex flex-wrap items-center justify-between gap-3">
	<p class="deployment-hint">
		{lastFetched
			? `Last fetched ${new Date(lastFetched).toLocaleString()}.`
			: 'Targets have not been fetched yet.'}
	</p>
	<button type="button" class="deployment-button" onclick={refresh} disabled={busy}>
		Refresh branches and tags
	</button>
</div>
{#if error}
	<p class="feedback error" role="alert">{error}</p>
{:else if !loaded}
	<p class="deployment-hint" role="status">Loading branches and tags…</p>
{/if}
<div class="picker">
	<label class="deployment-field">
		Find a branch or tag
		<input
			aria-label={item ? `Search targets for ${item.name}` : undefined}
			placeholder="Search branches and tags"
			bind:value={search}
			disabled={busy}
		/>
	</label>
	<label class="deployment-field">
		Branch or tag, or a fixed commit
		<select
			aria-label={item ? `Target for ${item.name}` : 'Branch or tag'}
			bind:value={selection}
			aria-invalid={loaded && !!selection && selection !== 'commit' && !target}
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
{#if loaded && !matches.length}
	<p role="status" class="deployment-hint">
		{search
			? 'No matching branches or tags.'
			: 'No cached branches or tags. Refresh to check for updates.'}
	</p>
{/if}
{#if selection === 'commit'}
	<label class="deployment-field"
		>Full commit ID
		<input
			class="mono"
			bind:value={commit}
			aria-invalid={!!commit && !target}
			aria-describedby={!target ? 'commit-hint' : undefined}
			disabled={busy}
			required
			pattern="[0-9a-fA-F]{40}"
			spellcheck="false"
			autocomplete="off"
		/>
	</label>
	{#if !target}<p
			id="commit-hint"
			role="status"
			class={commit ? 'feedback error' : 'deployment-hint'}
		>
			Enter all 40 hexadecimal characters of the commit ID.
		</p>{/if}
{:else if loaded && selection && !target}
	<p role="alert" class="feedback warning">
		This reference isn’t in the cache. Refresh or choose another target.
	</p>
{/if}
{#if target}
	{@const Icon = targetIcons[target.targetKind]}
	<p class="deployment-preview summary" role="status">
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
	.summary {
		display: flex;
		gap: 8px;
		align-items: start;
	}
	code {
		margin-right: 6px;
	}
</style>

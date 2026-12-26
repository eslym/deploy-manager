<script lang="ts">
	import {
		isReservedPublicationFolder,
		isValidPublicationFolder,
		publicationFolderPattern,
		publicationFolderPreview
	} from '#lib/publication-folder.js';

	let {
		root,
		folder = $bindable(),
		disabled,
		moving = false,
		error
	}: {
		root: string;
		folder: string;
		disabled: boolean;
		moving?: boolean;
		error: string;
	} = $props();
	let preview = $derived(publicationFolderPreview(root, folder));
	let invalid = $derived(!!folder && !isValidPublicationFolder(folder));
</script>

<label class="deployment-field">
	{moving ? 'Publication folder (within the publication root)' : 'Publication folder'}
	<input
		id={moving ? 'move-publication-path' : 'publication-folder'}
		class="mono"
		bind:value={folder}
		{disabled}
		aria-describedby="publication-folder-hint"
		aria-invalid={invalid}
		pattern={publicationFolderPattern}
		maxlength="100"
		required
	/>
</label>
<div id="publication-folder-hint" class="deployment-hint">
	One folder name, with no slashes. Use letters, numbers, dots, hyphens or underscores; start with a
	letter or number.
	{#if invalid}
		<p role="alert" class="feedback error mt-2">
			{isReservedPublicationFolder(folder)
				? 'This folder name is reserved. Choose another.'
				: 'Enter a single folder name, not a path.'}
		</p>
	{/if}
</div>
{#if error}
	<p role="alert" class="feedback error">{error}</p>
{:else if root}
	<div class="deployment-preview" aria-live="polite">
		<p>Publication root: <code>{root}</code></p>
		{#if preview}<p>Full path: <code>{preview}</code></p>{/if}
	</div>
{:else}
	<p role="status" class="deployment-hint">Loading publication root…</p>
{/if}

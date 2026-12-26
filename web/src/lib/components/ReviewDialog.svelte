<script lang="ts">
	import type { Snippet } from 'svelte';
	import { modalAttachment } from '#lib/modal.js';

	let {
		title,
		children,
		confirmLabel,
		disabled,
		oncancel,
		onconfirm
	}: {
		title: string;
		children: Snippet;
		confirmLabel: string;
		disabled: boolean;
		oncancel: () => void;
		onconfirm: () => void;
	} = $props();
	const uid = $props.id();
	const modal = modalAttachment(
		() => oncancel(),
		() => false,
		'button'
	);

	function finish(button: HTMLButtonElement, action: () => void) {
		button.closest('dialog')?.close();
		action();
	}
</script>

<dialog class="app-modal" {@attach modal} aria-labelledby={uid}>
	<div class="grid gap-4 text-sm wrap-anywhere">
		<div class="grid max-h-[60dvh] gap-4 overflow-y-auto">
			<h2 id={uid}>{title}</h2>
			{@render children()}
		</div>
		<div class="flex flex-wrap justify-between gap-2">
			<button type="button" onclick={(event) => finish(event.currentTarget, oncancel)}
				>Cancel</button
			>
			<button
				type="button"
				class="primary"
				{disabled}
				onclick={(event) => finish(event.currentTarget, onconfirm)}>{confirmLabel}</button
			>
		</div>
	</div>
</dialog>

<style>
	dialog {
		width: min(100% - 32px, 32rem);
		background: var(--paper);
		color: inherit;
		border: 1px solid var(--line);
		padding: 20px;
		box-shadow: var(--shadow);
	}
	button {
		min-height: 40px;
		padding-inline: 12px;
		border-radius: var(--control-radius);
		border: 1px solid var(--line);
		font-weight: 500;
	}
	button:hover:enabled {
		border-color: var(--accent);
	}
	button:disabled {
		opacity: 0.6;
	}
	.primary {
		background: var(--primary);
		color: white;
	}
</style>

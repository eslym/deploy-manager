<script lang="ts">
	import type { Snippet } from 'svelte';

	let { title, children }: { title: string; children: Snippet } = $props();
</script>

<main>
	<section class="surface">
		<strong>
			<img src="/favicon.svg" alt="" width="32" height="32" />
			Deploy Manager
		</strong>
		<h1>{title}</h1>
		{@render children()}
	</section>
</main>

<style>
	main {
		display: grid;
		place-items: center;
		min-height: 100svh;
		padding: 1rem;
	}

	section {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 1rem;
		width: min(100%, 28rem);
		padding: clamp(1.25rem, 6vw, 2.5rem);
	}

	strong {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		margin-bottom: 0.5rem;
	}
</style>

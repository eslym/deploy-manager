<script lang="ts">
	import './layout.css';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();
</script>

<svelte:head>
	<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48" type="image/x-icon" />
	<link rel="icon" href="/favicon.svg" type="image/svg+xml" sizes="any" />
</svelte:head>

{@render children()}

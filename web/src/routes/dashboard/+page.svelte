<script lang="ts">
	import { ArrowRight, KeyRound, LayoutGrid, Server } from '@lucide/svelte';

	const links = [
		{
			href: '/dashboard/projects',
			icon: LayoutGrid,
			title: 'Projects',
			description: 'Add repositories and manage deployments.'
		},
		{
			href: '/dashboard/keys',
			icon: KeyRound,
			title: 'Repository keys',
			description: 'Manage SSH keys and their project assignments.'
		},
		{
			href: '/dashboard/ssh-hosts',
			icon: Server,
			title: 'SSH hosts',
			description: 'Review host fingerprints and trust warnings.'
		}
	];
</script>

<svelte:head><title>Dashboard · Deploy Manager</title></svelte:head>

<main>
	<h1>Dashboard</h1>
	<p class="sub">You’re signed in as administrator.</p>
	<div class="grid">
		{#each links as { href, icon: Icon, title, description } (href)}
			<a class="card" {href}>
				<div class="intro">
					<span class="emblem"><Icon size={20} /></span>
					<h2>{title}</h2>
					<ArrowRight size={17} />
				</div>
				<p>{description}</p>
			</a>
		{/each}
	</div>
</main>

<style>
	h1 {
		font-size: 32px;
		font-weight: 700;
		line-height: 1.25;
		letter-spacing: -0.048em;
	}
	h2 {
		font-size: 18px;
		font-weight: 700;
		letter-spacing: -0.038em;
		margin-right: auto;
	}
	p {
		color: var(--muted);
		font-size: 14px;
		margin-top: 16px;
	}
	.sub {
		margin: 8px 0 22px;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 20px;
	}
	.card {
		background: var(--paper);
		border: 1px solid var(--line);
		box-shadow: var(--shadow);
		border-radius: var(--card-radius);
		padding: 22px;
		transition: border-color 0.17s;
	}
	.card:hover {
		border-color: var(--accent);
		color: var(--accent);
	}
	.intro {
		display: flex;
		align-items: center;
		gap: 13px;
	}
	.emblem {
		display: grid;
		place-items: center;
		width: 44px;
		height: 44px;
		border-radius: 12px;
		background: var(--soft);
		color: var(--accent);
	}
	@media (max-width: 940px) {
		.grid {
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 15px;
		}
	}
	@media (max-width: 660px) {
		.grid {
			grid-template-columns: 1fr;
			gap: 13px;
		}
		.card {
			padding: 18px;
		}
		h1 {
			font-size: 26px;
		}
	}
</style>

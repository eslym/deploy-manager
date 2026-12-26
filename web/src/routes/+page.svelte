<svelte:head>
	<title>Deploy Manager</title>
	<meta name="description" content="Sign in to manage deployments and releases." />
</svelte:head>

<main>
	<section class="surface">
		<strong>
			<img src="/favicon.svg" alt="" width="32" height="32" />
			Deploy Manager
		</strong>
		<h1>Manage deployments and releases</h1>
		<p class="text-(--muted)">Sign in to review your projects and publish releases.</p>
		<a class="primary-action" href="/login">Sign in</a>
		<p class="text-(--muted)">
			First time here? Open the link printed by <code>deploy-manager setup</code>.
			<a class="text-link" href="/register">Administrator setup instructions</a>
		</p>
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
		justify-items: start;
		gap: 1rem;
		width: min(100%, 30rem);
		padding: clamp(1.25rem, 6vw, 2.5rem);
	}

	strong {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		margin-bottom: 0.5rem;
	}

	.primary-action {
		margin-top: 0.5rem;
	}
</style>

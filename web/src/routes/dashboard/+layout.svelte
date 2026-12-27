<script lang="ts">
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import {
		Activity,
		ChevronDown,
		HardDrive,
		KeyRound,
		LayoutGrid,
		LoaderCircle,
		LockKeyhole,
		LogOut,
		Menu,
		Moon,
		Server,
		Sun
	} from '@lucide/svelte';
	import { onMount } from 'svelte';
	import { showDialog } from '../../lib/modal.js';
	import { sdk } from '../../lib/sdk/index.js';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();
	let busy = $state(false);
	let status = $state('');
	const destinations = [
		{ href: '/dashboard/projects', label: 'Projects', icon: LayoutGrid },
		{ href: '/dashboard/activity', label: 'Activity', icon: Activity },
		{ href: '/dashboard/keys', label: 'Repository keys', icon: KeyRound },
		{ href: '/dashboard/ssh-hosts', label: 'SSH hosts', icon: Server },
		{ href: '/dashboard/storage', label: 'Storage', icon: HardDrive }
	];
	let dark = $state(document.documentElement.dataset.theme === 'dark');
	let open = $state<'navigation' | 'account' | null>(null);

	function switchTheme() {
		dark = !dark;
		const theme = dark ? 'dark' : 'light';
		document.documentElement.dataset.theme = theme;
		try {
			localStorage.setItem('theme', theme);
		} catch {
			// Keep the current tab usable when storage is blocked.
		}
	}

	function closeOutside(event: Event) {
		if (open && event.target instanceof Element && !event.target.closest(`[data-menu="${open}"]`)) {
			open = null;
		}
	}

	function dismiss(event: KeyboardEvent) {
		if (open && event.key === 'Escape') {
			document.getElementById(`${open}-trigger`)?.focus();
			open = null;
		}
	}

	afterNavigate(() => {
		open = null;
	});

	onMount(() => {
		const unsubscribeEvents = sdk.events.subscribe(() => {});
		const handleSessionLost = () => {
			const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
			const query = new URLSearchParams({ next });
			void goto(`/login?${query.toString()}`, { replaceState: true });
		};
		window.addEventListener('deploy-manager:session-lost', handleSessionLost);
		return () => {
			window.removeEventListener('deploy-manager:session-lost', handleSessionLost);
			unsubscribeEvents();
		};
	});

	async function logout() {
		if (busy) return;
		open = null;
		document.getElementById('account-trigger')?.focus();
		busy = true;
		status = '';
		try {
			await sdk.auth.logout();
			await goto('/login', { replaceState: true });
		} catch {
			status = 'Could not sign out. Check your connection and try again.';
			busy = false;
		}
	}
</script>

<svelte:head>
	<title>Dashboard · Deploy Manager</title>
</svelte:head>

<svelte:window onkeydown={dismiss} onpointerdown={closeOutside} onfocusin={closeOutside} />

<div class="dashboard">
	<header>
		<div class="top">
			<a
				class="brand"
				href="/dashboard"
				aria-current={page.url.pathname === '/dashboard' ? 'page' : undefined}
			>
				<img src="/favicon.svg" width="34" height="34" alt="" />
				Deploy Manager
			</a>
			<div class="navigation" data-menu="navigation">
				<button
					id="navigation-trigger"
					class="square"
					aria-label="Menu"
					aria-controls="destinations"
					aria-expanded={open === 'navigation'}
					onclick={() => (open = open === 'navigation' ? null : 'navigation')}
					><Menu size={20} /></button
				>
				<nav id="destinations" aria-label="Dashboard">
					{#each destinations as { href, label, icon: Icon } (href)}
						<a
							{href}
							aria-current={page.url.pathname === href
								? 'page'
								: page.url.pathname.startsWith(`${href}/`)
									? 'location'
									: undefined}
						>
							<Icon size={17} />{label}
						</a>
					{/each}
				</nav>
			</div>
			<button
				class="square"
				aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}
				onclick={switchTheme}
			>
				{#if dark}<Sun size={18} />{:else}<Moon size={18} />{/if}
			</button>
			<div class="sep"></div>
			<div class="anchor" data-menu="account">
				<button
					id="account-trigger"
					aria-label="Account"
					aria-expanded={open === 'account'}
					onclick={() => (open = open === 'account' ? null : 'account')}
				>
					<span class="avatar">AD</span><ChevronDown size={15} />
				</button>
				{#if open === 'account'}
					<div class="menu">
						<div class="caption">Administrator</div>
						<a href="/account/password"><LockKeyhole size={16} />Change password</a>
						<button onclick={logout} disabled={busy}><LogOut size={16} />Sign out</button>
					</div>
				{/if}
			</div>
		</div>
		<div role="status">{status}</div>
	</header>
	{#if busy}
		<dialog
			class="app-modal"
			aria-labelledby="logout-title"
			{@attach showDialog}
			oncancel={(event) => event.preventDefault()}
		>
			<LoaderCircle
				size={20}
				color="var(--accent)"
				class="motion-safe:animate-spin"
				aria-hidden="true"
			/>
			<span id="logout-title">Signing out…</span>
		</dialog>
	{/if}
	{@render children()}
</div>

<style>
	dialog {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 20px 24px;
		background: var(--paper);
		color: var(--fg);
		border: 1px solid var(--line);
	}
	.dashboard :global(> main) {
		padding: 42px 0 80px;
	}
	@media (min-width: 1450px) {
		.dashboard :global(> main) {
			padding-top: 58px;
		}
	}
	@media (max-width: 810px) {
		.dashboard :global(> main) {
			padding-top: 26px;
		}
	}
	header {
		background: var(--paper);
		border-bottom: 1px solid var(--line);
	}
	.dashboard :global(> main),
	.top,
	[role='status'] {
		width: min(var(--content-width), 90%);
		margin: auto;
	}
	.top,
	button,
	a,
	nav,
	.navigation {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 14px;
	}
	.top {
		height: 74px;
		gap: 10px;
		position: relative;
	}
	.brand {
		font-size: 19px;
		letter-spacing: -0.05em;
		font-weight: 700;
		gap: 10px;
		line-height: 1.1;
	}
	.brand img {
		flex: none;
	}
	.navigation {
		margin: 0 auto 0 36px;
	}
	.navigation,
	nav {
		align-self: stretch;
	}
	nav {
		gap: 28px;
		align-items: stretch;
	}
	nav a {
		position: relative;
		color: var(--muted);
	}
	nav a[aria-current],
	nav a:hover,
	.brand:hover {
		color: var(--accent);
	}
	nav a[aria-current] {
		font-weight: 700;
	}
	nav a[aria-current]::after {
		content: '';
		position: absolute;
		bottom: -1px;
		width: 100%;
		height: 3px;
		border-radius: 2px;
		background: currentColor;
	}
	button {
		cursor: pointer;
		justify-content: center;
		min-height: 36px;
		border-radius: 7px;
	}
	button:hover,
	button[aria-expanded='true'],
	.menu a:hover {
		background: var(--faint);
		color: var(--fg);
	}
	.square {
		width: 36px;
		flex: none;
		color: var(--muted);
	}
	#navigation-trigger {
		display: none;
	}
	.sep {
		height: 23px;
		width: 1px;
		background: var(--line);
		margin: 0 7px;
	}
	.avatar {
		background: #d9eee4;
		color: #155d47;
		border: 1px solid #c2e0d3;
		display: grid;
		place-items: center;
		border-radius: 50%;
		width: 34px;
		height: 34px;
		font-size: 13px;
		font-weight: 700;
	}
	.anchor {
		position: relative;
	}
	.menu {
		position: absolute;
		top: calc(100% + 6px);
		right: 0;
		z-index: 10;
		background: var(--paper);
		padding: 6px;
		border: 1px solid var(--line);
		box-shadow: 0 8px 28px #111d1919;
		border-radius: 11px;
		width: max-content;
		max-width: 90vw;
	}
	.menu a,
	.menu button {
		justify-content: flex-start;
		width: 100%;
		padding: 9px 11px;
		border-radius: 6px;
	}
	.caption {
		font-size: 13px;
		padding: 7px 11px;
		color: var(--muted);
	}
	[role='status']:not(:empty) {
		color: var(--err);
		padding-bottom: 12px;
	}
	@media (max-width: 1070px) {
		.dashboard :global(> main),
		.top,
		[role='status'] {
			width: 93%;
		}
		.navigation {
			margin-left: 16px;
		}
		nav {
			gap: 18px;
		}
	}
	@media (max-width: 980px) {
		.top {
			height: 64px;
			gap: 6px;
		}
		.navigation {
			margin: 0 0 0 auto;
		}
		#navigation-trigger {
			display: flex;
		}
		.sep,
		nav,
		nav a[aria-current]::after {
			display: none;
		}
		[aria-expanded='true'] + nav {
			display: grid;
			position: absolute;
			inset: 100% 0 auto;
			gap: 2px;
			z-index: 10;
			padding: 6px;
			border: 1px solid var(--line);
			background: var(--paper);
			border-radius: 11px;
			box-shadow: 0 8px 28px #111d1919;
		}
		nav a {
			padding: 10px;
			border-radius: 6px;
		}
		nav a[aria-current] {
			background: var(--soft);
		}
		nav a:hover {
			background: var(--faint);
		}
	}
	@media (max-width: 660px) {
		.dashboard :global(> main),
		.top,
		[role='status'] {
			width: calc(100% - 32px);
		}
		.brand {
			font-size: 17px;
			gap: 6px;
		}
		.brand img {
			width: 29px;
			height: 29px;
		}
		#account-trigger :global(svg) {
			display: none;
		}
	}
</style>

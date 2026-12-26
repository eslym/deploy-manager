<script lang="ts">
	import { afterNavigate, goto } from '$app/navigation';
	import { tick } from 'svelte';
	import { createCredentialFlow } from '../credential-flow.svelte.js';
	import { setupGrant } from '../setup-grant.svelte.js';
	import AuthCard from './AuthCard.svelte';

	let { purpose, hasGrant }: { purpose: 'registration' | 'recovery'; hasGrant: boolean } = $props();
	let flow = $derived(createCredentialFlow(purpose));
	let registration = $derived(purpose === 'registration');
	let title = $derived(registration ? 'Create administrator' : 'Recover administrator');
	let link = $derived(registration ? 'setup' : 'recovery');
	let grantAvailable = $derived(hasGrant && setupGrant.ready);
	let failure = $derived(
		!flow.state.pending && !flow.state.complete && (!hasGrant || !!flow.state.statusMessage)
	);
	let statusMessage = $derived(
		flow.state.statusMessage ||
			(!hasGrant
				? `This ${link} link is incomplete. Ask an administrator to issue a new one.`
				: !grantAvailable
					? `Securing your ${link} link…`
					: registration
						? 'Choose a password for the administrator account.'
						: 'Choose a new password for the administrator account.')
	);

	afterNavigate((navigation) => {
		flow.sanitizeURL(
			navigation.to?.url,
			(url) => goto(url, { replace: true, shallow: true }),
			() => window.location.href
		);
	});

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		const form = event.currentTarget as HTMLFormElement;
		const passwordField = form.elements.namedItem('password') as HTMLInputElement;
		await flow.submit(passwordField);
		if (failure) {
			await tick();
			passwordField.focus();
		}
	}
</script>

<svelte:head>
	<title>{title} · Deploy Manager</title>
	<meta name="referrer" content="no-referrer" />
</svelte:head>

<AuthCard {title}>
	<p id="credential-status" class={failure ? 'feedback error' : 'text-(--muted)'} role="status">
		{statusMessage}
	</p>
	{#if grantAvailable && !flow.state.complete}
		<form class="grid gap-2" onsubmit={submit} novalidate>
			<label class="font-semibold" for="password"
				>{registration ? 'Password' : 'Replace password'}</label
			>
			<input
				class="min-h-11 min-w-0 rounded-(--control-radius) border border-(--muted) px-3"
				aria-describedby="credential-status password-hint"
				id="password"
				name="password"
				type="password"
				autocomplete="new-password"
				minlength="12"
				required
				disabled={flow.state.pending}
			/>
			<p id="password-hint" class="text-sm text-(--muted)">
				Use at least 12 characters. Your password stays in this browser.
			</p>
			<button class="primary-action mt-3" type="submit" disabled={flow.state.pending}>
				{registration
					? flow.state.pending
						? 'Creating account…'
						: 'Create account'
					: flow.state.pending
						? 'Replacing password…'
						: 'Replace password'}
			</button>
		</form>
	{/if}
	<a class="justify-self-start text-sm underline underline-offset-4" href="/">Return to start</a>
</AuthCard>

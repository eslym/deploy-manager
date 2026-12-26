<script lang="ts">
	import { goto } from '$app/navigation';
	import { tick } from 'svelte';
	import { sdk, serverErrorCode } from '../../../lib/sdk/index.js';

	let status = $state('');
	let failure = $state('');
	let signInRequired = $state(false);
	let busy = $state(false);
	let complete = $state(false);

	class PasswordChangeError extends Error {}
	class SignInRequired extends PasswordChangeError {}

	async function send<T>(request: () => Promise<{ data: T }>): Promise<T> {
		try {
			return (await request()).data;
		} catch (error) {
			const code = serverErrorCode(error);
			if (code === 'auth.session_required')
				throw new SignInRequired('Your session expired. Sign in again, then retry.');
			if (code === 'auth.login_failed')
				throw new PasswordChangeError(
					'Your current password was not accepted. Check it and try again.'
				);
			if (code === 'auth.recent_login_required')
				throw new SignInRequired('Sign in again before changing your password.');
			throw new PasswordChangeError(
				'The secure password change could not be completed. Check your connection and try again.'
			);
		}
	}

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (busy || complete || signInRequired) return;
		const form = event.currentTarget as HTMLFormElement;
		const currentField = form.elements.namedItem('current-password') as HTMLInputElement;
		const newField = form.elements.namedItem('new-password') as HTMLInputElement;
		let currentPassword = currentField.value;
		let newPassword = newField.value;
		currentField.value = '';
		newField.value = '';
		if (newPassword.length < 12) {
			currentPassword = '';
			newPassword = '';
			failure = 'Use a new password with at least 12 characters.';
			currentField.focus();
			return;
		}
		busy = true;
		failure = '';
		status = 'Checking your current password…';
		try {
			// Keep OPAQUE/WASM out of shared chunks until the user submits.
			const opaque = await import('@serenity-kit/opaque');
			await opaque.ready;
			if (
				typeof opaque.client?.startLogin !== 'function' ||
				typeof opaque.client?.startRegistration !== 'function'
			) {
				throw new PasswordChangeError(
					'Secure password change could not start. Enable JavaScript and WebAssembly, then reload.'
				);
			}
			const keyStretching = {
				'argon2id-custom': { iterations: 1, memory: 65536, parallelism: 4 }
			};
			let loginStart: ReturnType<typeof opaque.client.startLogin> | null = opaque.client.startLogin(
				{ password: currentPassword }
			);
			let loginState = loginStart.clientLoginState;
			const challenge = await send<{ value: string; transaction?: string }>(() =>
				sdk.auth.loginStart({ value: loginStart!.startLoginRequest })
			);
			loginStart = null;
			const loginTransaction = challenge?.transaction;
			if (!loginTransaction || !challenge?.value) {
				throw new PasswordChangeError(
					'Could not verify your current password. Check it and try again.'
				);
			}
			let loginFinish: ReturnType<typeof opaque.client.finishLogin> | null =
				opaque.client.finishLogin({
					password: currentPassword,
					loginResponse: challenge.value,
					clientLoginState: loginState,
					keyStretching
				});
			loginState = '';
			currentPassword = '';
			if (!loginFinish?.finishLoginRequest) {
				throw new PasswordChangeError('Current password was not accepted. Check it and try again.');
			}
			const loginRequest = loginFinish.finishLoginRequest;
			loginFinish = null;
			await send(() =>
				sdk.auth.loginFinish({ transaction: loginTransaction, value: loginRequest })
			);
			status = 'Saving your new password…';
			let registrationStart: ReturnType<typeof opaque.client.startRegistration> | null =
				opaque.client.startRegistration({ password: newPassword });
			const registrationResponse = await send<{ value: string; transaction?: string }>(() =>
				sdk.auth.passwordChangeStart({ value: registrationStart!.registrationRequest })
			);
			if (!registrationResponse?.value) {
				throw new PasswordChangeError(
					'Could not start the new password registration. Retry the change.'
				);
			}
			let registrationFinish: ReturnType<typeof opaque.client.finishRegistration> | null =
				opaque.client.finishRegistration({
					password: newPassword,
					registrationResponse: registrationResponse.value,
					clientRegistrationState: registrationStart.clientRegistrationState,
					keyStretching
				});
			newPassword = '';
			registrationStart = null;
			if (!registrationFinish?.registrationRecord) {
				throw new PasswordChangeError(
					'Could not create the new password record. Retry the change.'
				);
			}
			const record = registrationFinish.registrationRecord;
			registrationFinish = null;
			await send(() => sdk.auth.passwordChangeFinish({ value: record }));
			complete = true;
			status = 'Password changed. Sign in with your new password.';
		} catch (error) {
			status = '';
			signInRequired = error instanceof SignInRequired;
			failure =
				error instanceof PasswordChangeError
					? error.message
					: 'Secure password change could not be initialized or completed. Enable JavaScript and WebAssembly, then reload and try again.';
		} finally {
			currentPassword = '';
			newPassword = '';
			currentField.value = '';
			newField.value = '';
			busy = false;
			await tick();
			if (!complete && !signInRequired) currentField.focus();
		}
	}
</script>

<svelte:head>
	<title>Change password · Deploy Manager</title>
	<meta name="referrer" content="no-referrer" />
</svelte:head>

<main class="mx-auto my-8 w-[min(100%-2rem,30rem)] text-sm">
	{#if !complete && !signInRequired}
		<a class="text-link" href="/dashboard">← Dashboard</a>
	{/if}
	<section class="surface mt-4 grid gap-5 p-5 sm:p-8">
		<header>
			<p class="mb-1 font-semibold text-(--muted)">Account security</p>
			<h1>Change password</h1>
		</header>
		<p role="status" class={{ feedback: complete, empty: !status }}>{status}</p>
		{#if failure}
			<p class="feedback error" role="alert">{failure}</p>
		{/if}
		{#if !complete && !signInRequired}
			<form class="grid gap-2" onsubmit={submit} aria-busy={busy}>
				<label class="font-semibold" for="current-password">Current password</label>
				<input
					id="current-password"
					name="current-password"
					type="password"
					autocomplete="current-password"
					required
					readonly={busy}
				/>
				<label class="mt-2 font-semibold" for="new-password">New password</label>
				<input
					aria-describedby="password-hint"
					id="new-password"
					name="new-password"
					type="password"
					autocomplete="new-password"
					minlength="12"
					required
					readonly={busy}
				/>
				<p id="password-hint" class="text-(--muted)">Use at least 12 characters.</p>
				<p class="my-3">Changing your password signs you out on all devices.</p>
				<button class="primary-action" type="submit" aria-disabled={busy}>
					{busy ? 'Changing password…' : 'Change password'}
				</button>
			</form>
		{:else}
			<button
				class="primary-action"
				{@attach (button) => button.focus()}
				onclick={() => goto('/login', { replaceState: true })}
			>
				Continue to sign in
			</button>
		{/if}
	</section>
</main>

<style>
	input {
		width: 100%;
		min-width: 0;
		padding: 9px 12px;
		border: 1px solid var(--muted);
		border-radius: var(--control-radius);
		background: var(--paper);
		color: var(--fg);
		font-size: 1rem;
	}

	.empty {
		position: absolute;
	}

	button[aria-disabled='true'] {
		cursor: wait;
		opacity: 0.75;
	}
</style>

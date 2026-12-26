<script lang="ts">
	import { goto } from '$app/navigation';
	import { tick } from 'svelte';
	import AuthCard from '../../lib/components/AuthCard.svelte';
	import { BrowserSDKError, sdk } from '../../lib/sdk/index.js';

	let failure = $state('');
	let busy = $state(false);

	class LoginError extends Error {}

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (busy) return;

		const form = event.currentTarget as HTMLFormElement;
		const passwordField = form.elements.namedItem('password') as HTMLInputElement;
		let password = passwordField.value;
		passwordField.value = '';
		busy = true;
		failure = '';

		try {
			// Load OPAQUE only when the user submits the login form.
			const opaque = await import('@serenity-kit/opaque');
			await opaque.ready;
			if (typeof opaque.client?.startLogin !== 'function') {
				throw new LoginError(
					'Secure sign-in could not start. Check that JavaScript and WebAssembly are enabled, then reload this page.'
				);
			}

			const start = opaque.client.startLogin({ password });
			const challenge = (await sdk.auth.loginStart({ value: start.startLoginRequest })).data;
			if (!challenge.transaction)
				throw new LoginError('Sign-in failed. Check your password and try again.');
			if (typeof opaque.client?.finishLogin !== 'function') {
				throw new LoginError('Secure sign-in could not finish. Reload this page and try again.');
			}
			const keyStretching = {
				'argon2id-custom': { iterations: 1, memory: 65536, parallelism: 4 }
			};
			const finish = opaque.client.finishLogin({
				password,
				loginResponse: challenge.value,
				clientLoginState: start.clientLoginState,
				keyStretching
			});
			if (!finish?.finishLoginRequest) {
				throw new LoginError('Sign-in failed. Check your password and try again.');
			}
			password = '';
			await sdk.auth.loginFinish({
				transaction: challenge.transaction,
				value: finish.finishLoginRequest
			});
			await goto('/dashboard', { replaceState: true });
		} catch (error) {
			if (error instanceof BrowserSDKError) {
				failure =
					error.outcome.kind === 'server' && error.outcome.code === 'auth.login_failed'
						? 'Sign-in failed. Check your password and try again.'
						: 'Sign-in could not be completed. Check your connection and try again.';
			} else {
				failure =
					error instanceof LoginError
						? error.message
						: 'Secure sign-in could not be initialized or completed. Check that JavaScript and WebAssembly are enabled, then reload and try again.';
			}
		} finally {
			password = '';
			passwordField.value = '';
			busy = false;
		}
		if (failure) {
			await tick();
			passwordField.focus();
		}
	}
</script>

<svelte:head>
	<title>Sign in · Deploy Manager</title>
	<meta name="referrer" content="no-referrer" />
</svelte:head>

<AuthCard title="Sign in">
	<p id="login-status" class={failure ? 'feedback error' : 'text-(--muted)'} role="status">
		{busy ? 'Signing in…' : failure || 'Enter your password to sign in.'}
	</p>
	<form class="grid gap-2" onsubmit={submit}>
		<label class="font-semibold" for="password">Password</label>
		<input
			class="min-h-11 min-w-0 rounded-(--control-radius) border border-(--muted) px-3"
			aria-describedby="login-status"
			id="password"
			name="password"
			type="password"
			autocomplete="current-password"
			required
			disabled={busy}
		/>
		<button class="primary-action mt-3" type="submit" disabled={busy}>
			{busy ? 'Signing in…' : 'Sign in'}
		</button>
	</form>
</AuthCard>

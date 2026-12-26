import {
	beginSetupGrantSanitizing,
	clearSetupGrant,
	getSetupGrant,
	markSetupGrantReady,
	rememberSetupGrant,
	setupGrant
} from './setup-grant.svelte.js';
import { sdk, serverErrorCode } from './sdk/index.js';

export class CredentialFlowError extends Error {}

const labels = {
	registration: { name: 'Registration', link: 'setup', command: 'deploy-manager setup' },
	recovery: { name: 'Recovery', link: 'recovery', command: 'deploy-manager recover' }
};

type Purpose = keyof typeof labels;

export function createCredentialFlow(purpose: Purpose) {
	const { link, command } = labels[purpose];
	const incomplete = `This ${link} link is incomplete. Run ${command} on the server and open the full link it prints.`;
	const state = $state({ pending: false, complete: false, statusMessage: '' });

	return {
		state,
		link,
		incomplete,
		hasGrant() {
			return Boolean(getSetupGrant());
		},
		intakeGrant(fragment: string) {
			if (fragment) rememberSetupGrant(fragment);
		},
		async sanitizeURL(
			target: URL | undefined,
			navigate: (url: URL) => Promise<unknown>,
			currentURL: () => string
		) {
			if (
				!target ||
				target.pathname !== (purpose === 'registration' ? '/register' : '/recover') ||
				!target.hash
			)
				return;
			if (!getSetupGrant() || !beginSetupGrantSanitizing()) return;

			const cleanURL = new URL(target);
			cleanURL.hash = '';
			state.statusMessage = '';
			try {
				await navigate(cleanURL);
				if (currentURL() === cleanURL.href) {
					markSetupGrantReady();
					return;
				}
			} catch {
				// Never display navigation errors: they may contain the original link.
			}
			clearSetupGrant();
			state.statusMessage = `Could not secure this ${link} link. Do not share the URL. Close this tab and run ${command} to get a new link.`;
		},
		async submit(passwordField: HTMLInputElement) {
			if (state.pending || state.complete) return;
			if (setupGrant.sanitizing) {
				passwordField.value = '';
				return;
			}
			const grant = getSetupGrant();
			if (!grant) {
				passwordField.value = '';
				state.statusMessage = incomplete;
				return;
			}
			let password = passwordField.value;
			passwordField.value = '';
			if (password.length < 12) {
				password = '';
				state.statusMessage = 'Use a password with at least 12 characters.';
				return;
			}
			state.pending = true;
			state.statusMessage =
				purpose === 'registration'
					? 'Creating your account securely…'
					: 'Replacing the administrator password securely…';
			try {
				await registerCredential(password, grant, purpose);
				state.complete = true;
				state.statusMessage =
					purpose === 'registration'
						? 'Administrator account created. You can close this page.'
						: 'Administrator password replaced. You can close this page.';
			} catch (cause) {
				state.statusMessage =
					cause instanceof CredentialFlowError
						? cause.message
						: `Secure ${purpose} could not be initialized or completed. Check that JavaScript and WebAssembly are enabled, then reopen the original link.`;
			} finally {
				password = '';
				passwordField.value = '';
				state.pending = false;
			}
		}
	};
}

export async function registerCredential(
	password: string,
	grant: string,
	purpose: Purpose
) {
	try {
		const opaque = await import('@serenity-kit/opaque');
		await opaque.ready;
		if (typeof opaque.client?.startRegistration !== 'function') {
			throw new CredentialFlowError(
				`Secure ${purpose} could not start. Check that JavaScript and WebAssembly are enabled, then reopen the original link.`
			);
		}

		const profile = { 'argon2id-custom': { iterations: 1, memory: 65536, parallelism: 4 } };
		const start = opaque.client.startRegistration({ password });
		const response = await send(
			() => sdk.auth.registerStart({ grant, value: start.registrationRequest }),
			purpose
		);
		if (
			!response ||
			typeof response.value !== 'string' ||
			typeof response.transaction !== 'string' ||
			response.transaction.length === 0
		) {
			throw new CredentialFlowError(
				`${labels[purpose].name} could not be completed. Ask an administrator for a new ${labels[purpose].link} link.`
			);
		}
		const finish = opaque.client.finishRegistration({
			password,
			registrationResponse: response.value,
			clientRegistrationState: start.clientRegistrationState,
			keyStretching: profile
		});
		password = '';
		const finishRegistration = {
			transaction: response.transaction,
			value: finish.registrationRecord
		};
		if (purpose === 'recovery') {
			await send(() => sdk.auth.recoveryFinish(finishRegistration), purpose);
		} else {
			await send(() => sdk.auth.registerFinish(finishRegistration), purpose);
		}
		clearSetupGrant();
	} finally {
		password = '';
	}
}

async function send<T>(request: () => Promise<{ data: T }>, purpose: Purpose): Promise<T> {
	try {
		return (await request()).data;
	} catch (error) {
		if (serverErrorCode(error) === 'auth.registration_expired') {
			throw new CredentialFlowError(
				`This ${labels[purpose].link} link is invalid, has expired or was already used. Ask an administrator for a new one.`
			);
		}
		throw new CredentialFlowError(
			`${labels[purpose].name} could not be completed. Check your connection and try again.`
		);
	}
}

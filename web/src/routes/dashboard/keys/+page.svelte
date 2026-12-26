<script lang="ts">
	import { Copy, KeyRound, Plus, Upload } from '@lucide/svelte';
	import { modalAttachment } from '#lib/modal.js';
	import { sdk, serverErrorCode } from '#lib/sdk/index.js';
	import type { RepositoryKey } from '#lib/sdk/repository.js';
	import { onMount, tick } from 'svelte';

	let keys = $state.raw<RepositoryKey[]>();
	let loadError = $state(false);
	let busy = $state(false);
	let error = $state('');
	let action = $state.raw<'generate' | 'import' | RepositoryKey>();
	let feedback = $state<{ id: string; message: string }>();
	const modal = modalAttachment(close, () => busy);

	function close() {
		action = undefined;
		error = '';
	}

	async function refresh() {
		if (loadError) keys = undefined;
		loadError = false;
		try {
			keys = (await sdk.repositoryKeys.list()).data;
		} catch {
			loadError = true;
		}
	}

	onMount(() =>
		sdk.resources.subscribe({
			identity: { kind: 'repository_keys' },
			read: () => sdk.repositoryKeys.list().then((result) => result.data),
			onValue: (value, cause) => {
				loadError = !!cause;
				if (!cause) keys = value ?? [];
			}
		})
	);

	async function save(form: HTMLFormElement) {
		if (busy) return;
		const name = (form.elements.namedItem('keyName') as HTMLInputElement).value.trim();
		const input = form.elements.namedItem('privateKey') as HTMLTextAreaElement | null;
		const privateKey = input?.value;
		if (input) input.value = '';
		if (!name || new TextEncoder().encode(name).length > 100) {
			error = 'Enter a key name between 1 and 100 bytes.';
			return;
		}
		busy = true;
		error = '';
		try {
			await sdk.repositoryKeys.create(
				privateKey === undefined ? { name, generate: true } : { name, privateKey }
			);
			await refresh();
			busy = false;
			await tick();
			close();
		} catch (cause) {
			error =
				serverErrorCode(cause) === 'request.too_large'
					? 'The private key is too large.'
					: input
						? 'Could not import the key. Check the format and paste an unencrypted private key.'
						: 'Could not generate the key. Try again.';
		} finally {
			busy = false;
		}
	}

	async function remove(key: RepositoryKey) {
		if (busy) return;
		busy = true;
		close();
		try {
			await sdk.repositoryKeys.delete(key.id);
		} catch (cause) {
			error =
				serverErrorCode(cause) === 'repository_key.in_use'
					? 'This key is assigned to a project. Assign another key before removing it.'
					: 'Could not remove the key. Try again.';
		} finally {
			await refresh();
			busy = false;
			await tick();
			document.getElementById('keys-title')?.focus();
		}
	}

	async function copy(key: RepositoryKey, element: HTMLElement) {
		feedback = undefined;
		try {
			await navigator.clipboard.writeText(key.publicKey);
			feedback = { id: key.id, message: 'Public key copied.' };
		} catch {
			window.getSelection()?.selectAllChildren(element);
			feedback = {
				id: key.id,
				message: 'Could not copy automatically. Copy the selected public key manually.'
			};
		}
	}
</script>

<svelte:head><title>Repository keys · Deploy Manager</title></svelte:head>
<main>
	<div class="row">
		<h1 id="keys-title" tabindex="-1">Repository keys</h1>
		<div class="row">
			<button
				disabled={busy}
				onclick={() => {
					error = '';
					action = 'import';
				}}><Upload size={16} />Import key</button
			>
			<button
				class="primary"
				disabled={busy}
				onclick={() => {
					error = '';
					action = 'generate';
				}}><Plus size={16} />Generate key</button
			>
		</div>
	</div>
	<p>
		Assign a key when connecting an SSH repository in <a href="/dashboard/projects">Projects</a>.
	</p>
	{#if !action && error}<p role="alert">{error}</p>{/if}
	{#if loadError}
		<div class="row" role="alert">
			Could not load repository keys. <button onclick={refresh}>Retry</button>
		</div>
	{:else if !keys}
		<p role="status">Loading repository keys…</p>
	{:else if !keys.length}
		<p class="panel">No repository keys yet.</p>
	{:else}
		<ul class="panel">
			{#each keys as key (key.id)}
				<li>
					<div class="row">
						<h2><KeyRound size={20} />{key.name}</h2>
						<a href={`/dashboard/projects?keyId=${encodeURIComponent(key.id)}`}
							>{key.projectCount} {key.projectCount === 1 ? 'project' : 'projects'}</a
						>
					</div>
					<p>{key.algorithm} · {key.bits} bits · <span class="mono">{key.fingerprint}</span></p>
					<p>Added {new Date(key.createdAt).toLocaleString()}</p>
					<code id="public-{key.id}">{key.publicKey}</code>
					<div class="row">
						<button onclick={() => copy(key, document.getElementById(`public-${key.id}`)!)}
							><Copy size={16} />Copy public key</button
						>
						<button
							class="danger"
							disabled={busy || key.projectCount > 0}
							onclick={() => {
								error = '';
								action = key;
							}}>Remove key</button
						>
					</div>
					<div role="status">{feedback?.id === key.id ? feedback.message : ''}</div>
				</li>
			{/each}
		</ul>
	{/if}
</main>

{#if action}
	<dialog class="panel" aria-labelledby="dialog-title" {@attach modal}>
		{#if typeof action === 'object'}
			{@const key = action}
			<h2 id="dialog-title">Remove key?</h2>
			<p>
				Removing <strong>{key.name}</strong> permanently deletes its private key from Deploy Manager.
			</p>
			<p class="mono">{key.fingerprint}</p>
			<div class="row">
				<button onclick={close}>Cancel</button>
				<button class="danger" onclick={() => remove(key)}>Remove key</button>
			</div>
		{:else}
			{@const importing = action === 'import'}
			<h2 id="dialog-title">{importing ? 'Import key' : 'Generate key'}</h2>
			<form
				onsubmit={(event) => {
					event.preventDefault();
					void save(event.currentTarget);
				}}
			>
				<label
					>{importing ? 'Name for imported key' : 'Key name'}<input
						name="keyName"
						required
						maxlength="100"
						disabled={busy}
					/></label
				>
				{#if importing}
					<label
						>Private key<textarea
							class="mono"
							name="privateKey"
							rows="6"
							required
							autocomplete="off"
							spellcheck="false"
							disabled={busy}
							aria-describedby="private-key-note"></textarea></label
					>
					<p id="private-key-note">
						Paste an unencrypted OpenSSH or PEM key: Ed25519, RSA (3072 bits or stronger), or ECDSA
						(P-256, P-384, P-521). The text clears when you submit.
					</p>
				{:else}
					<p>
						Deploy Manager encrypts the private key. Only the public key will be available to copy.
					</p>
				{/if}
				{#if error}<p role="alert">{error}</p>{/if}
				<div class="row">
					<button type="button" disabled={busy} onclick={close}>Cancel</button>
					<button class="primary" disabled={busy}
						>{importing ? 'Import private key' : 'Create Ed25519 key'}</button
					>
				</div>
			</form>
		{/if}
	</dialog>
{/if}

<style>
	main,
	form,
	li,
	label {
		display: grid;
		gap: 12px;
		min-width: 0;
	}
	.row,
	h2,
	button {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.row {
		flex-wrap: wrap;
		justify-content: space-between;
	}
	p,
	li,
	form {
		font-size: 14px;
	}
	p {
		color: var(--muted);
	}
	a,
	[role='status'] {
		color: var(--accent);
	}
	a {
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 3px;
	}
	button,
	input,
	textarea,
	code {
		border: 1px solid var(--line);
		border-radius: var(--control-radius);
		padding: 9px 12px;
		min-width: 0;
	}
	button {
		background: var(--paper);
		font-weight: 600;
	}
	button:enabled:hover {
		background: var(--faint);
	}
	button.primary {
		background: var(--primary);
		color: white;
	}
	button.primary:enabled:hover {
		background: #0c513f;
	}
	button:disabled {
		opacity: 0.5;
	}
	.danger,
	[role='alert'] {
		color: var(--err);
	}
	.panel {
		margin-top: 12px;
		background: var(--paper);
		border: 1px solid var(--line);
		border-radius: var(--card-radius);
		box-shadow: var(--shadow);
	}
	li,
	dialog,
	p.panel {
		padding: clamp(16px, 3vw, 24px);
	}
	li + li {
		border-top: 1px solid var(--line);
	}
	code {
		background: var(--faint);
		word-break: break-all;
		user-select: all;
	}
	[role='status']:empty {
		margin-top: -12px;
	}
	dialog.panel {
		margin: auto;
		width: min(480px, 92%);
	}
	dialog::backdrop {
		background: #10151580;
	}
	dialog > :not(h2) {
		margin-top: 16px;
	}
</style>

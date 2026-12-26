<script lang="ts">
	import { BrowserSDKError, sdk } from '#lib/sdk/index.js';
	import type { SSHHost } from '#lib/sdk/repository.js';
	import { Server } from '@lucide/svelte';
	import { onMount } from 'svelte';

	const identity = { kind: 'ssh_hosts' } as const;
	const changed = 'SSH host details changed. Review the latest fingerprint again.';
	let hosts = $state.raw<SSHHost[]>([]);
	let loading = $state(true);
	let error = $state('');
	let notice = $state('');
	let review = $state.raw<SSHHost>();
	let verified = $state(false);
	let saving = $state(false);
	function showDialog(node: HTMLDialogElement) {
		node.showModal();
		return () => node.close();
	}

	function address({ host, port }: SSHHost) {
		return `${host.includes(':') ? `[${host}]` : host}:${port}`;
	}

	function status(host: SSHHost) {
		if (host.trusted) return 'Trusted';
		if (/revoked/i.test(host.warning)) return 'Revoked';
		if (/changed/i.test(host.warning)) return 'Changed';
		return 'Unknown';
	}

	function refresh() {
		error = '';
		loading = true;
		sdk.resources.refresh(identity);
	}

	function dismiss() {
		review = undefined;
		verified = false;
	}

	onMount(() =>
		sdk.resources.subscribe({
			identity,
			read: () => sdk.sshHosts.list().then((result) => result.data),
			onValue: (value, cause) => {
				loading = false;
				if (cause) {
					error = cause instanceof Error ? cause.message : 'Could not load SSH hosts.';
					if (review && !saving) dismiss();
					return;
				}
				error = '';
				hosts = value ?? [];
				if (review && !saving) {
					const previous = review;
					const current = hosts.find((host) => address(host) === address(previous));
					if (
						!current ||
						current.fingerprint !== previous.fingerprint ||
						current.warning !== previous.warning ||
						current.trusted !== previous.trusted
					) {
						dismiss();
						notice = changed;
					}
				}
			}
		})
	);

	function openReview(host: SSHHost) {
		notice = '';
		review = host;
		verified = false;
	}

	async function confirmReview() {
		if (!review || saving || (!review.trusted && !verified)) return;
		const { host, port, fingerprint, trusted } = review;
		saving = true;
		try {
			const action = trusted ? sdk.sshHosts.revoke : sdk.sshHosts.approve;
			await action({ host, port, fingerprint, confirm: true });
			notice = trusted
				? `Approval revoked for ${address(review)}. Connections are blocked until you approve the key again.`
				: `Approved ${address(review)}. You can now retry the blocked Git operation.`;
		} catch (cause) {
			notice =
				cause instanceof BrowserSDKError &&
				cause.outcome.kind === 'server' &&
				cause.outcome.status === 409
					? changed
					: cause instanceof Error
						? cause.message
						: 'Could not update SSH host trust.';
		} finally {
			saving = false;
			dismiss();
			refresh();
		}
	}
</script>

<svelte:head><title>SSH host keys · Deploy Manager</title></svelte:head>

<main>
	<h1>SSH host keys</h1>
	<p>
		Host keys identify Git servers by hostname and port. Repository keys authenticate your projects.
	</p>
	{#if notice}<div role="status">{notice}</div>{/if}
	{#if error}
		<div role="alert">{error} <button onclick={refresh}>Try again</button></div>
	{:else if loading}
		<p role="status">Loading SSH hosts…</p>
	{:else}
		{#each [false, true] as trusted (trusted)}
			<section>
				<h2>{trusted ? 'Approved SSH hosts' : 'Host warnings'}</h2>
				{#each hosts.filter((host) => host.trusted === trusted) as host (address(host))}
					{@const state = status(host)}
					<article>
						<Server size={21} />
						<div class="details">
							<div class="title">
								<strong>{address(host)}</strong>
								<span data-status={state}>{state}</span>
							</div>
							<code>{host.fingerprint}</code>
							{#if !trusted}
								<p>
									{state === 'Changed'
										? 'The server presented a different key.'
										: state === 'Revoked'
											? 'Approval was revoked.'
											: 'This key is not approved.'}
									Connections are blocked. Verify this fingerprint independently before approving it.
								</p>
							{/if}
						</div>
						<button class={{ danger: trusted }} onclick={() => openReview(host)}>
							{trusted ? 'Revoke approval' : 'Review fingerprint'}
						</button>
					</article>
				{:else}
					<p>{trusted ? 'No approved SSH hosts.' : 'No SSH host warnings.'}</p>
				{/each}
			</section>
		{/each}
	{/if}
</main>

{#if review}
	<dialog
		{@attach showDialog}
		aria-labelledby="review-title"
		oncancel={(event) => {
			event.preventDefault();
			if (!saving) dismiss();
		}}
	>
		<h2 id="review-title">
			{review.trusted ? 'Revoke SSH host approval?' : 'Approve SSH host key?'}
		</h2>
		<div class="key">
			<strong>{address(review)}</strong>
			<code>{review.fingerprint}</code>
		</div>
		{#if review.trusted}
			<p>Future SSH connections to this host will be blocked until you approve its key again.</p>
		{:else}
			<p>
				Compare the complete fingerprint with one from your Git provider or server administrator.
				After approval, retry the blocked operation manually.
			</p>
			<label>
				<input type="checkbox" bind:checked={verified} disabled={saving} />
				I independently verified this fingerprint for this host and port.
			</label>
		{/if}
		<footer>
			<button disabled={saving} onclick={dismiss}>Cancel</button>
			<button
				class={{ danger: review.trusted, primary: !review.trusted }}
				disabled={saving || (!review.trusted && !verified)}
				onclick={confirmReview}
			>
				{saving ? 'Saving…' : review.trusted ? 'Revoke approval' : 'Approve verified host key'}
			</button>
		</footer>
	</dialog>
{/if}

<style>
	main {
		width: min(calc(100% - 2rem), var(--content-width));
		margin: auto;
		padding: 36px 0;
	}
	p,
	code {
		display: block;
		margin-top: 6px;
		color: var(--muted);
	}
	p,
	label {
		font-size: 14px;
	}
	section,
	dialog {
		background: var(--paper);
		border: 1px solid var(--line);
		border-radius: var(--card-radius);
		box-shadow: var(--shadow);
	}
	section,
	main > div {
		margin-top: 24px;
	}
	section h2,
	article,
	section > p {
		padding: 18px 22px;
	}
	section > p,
	article {
		border-top: 1px solid var(--line);
		margin: 0;
	}
	article,
	.title,
	footer,
	label {
		display: flex;
		align-items: center;
		gap: 12px;
		flex-wrap: wrap;
	}
	.details {
		flex: 1 1 420px;
		min-width: 0;
	}
	span {
		font-size: 12px;
		font-weight: 600;
		border-radius: 99px;
		padding: 3px 9px;
		background: var(--gold);
		color: var(--warn);
	}
	[data-status='Trusted'] {
		background: var(--soft);
		color: var(--ok);
	}
	[data-status='Changed'],
	[data-status='Revoked'],
	[role='alert'] {
		background: var(--rose);
		color: var(--err);
	}
	button {
		font-weight: 600;
		border: 1px solid var(--line);
		border-radius: var(--control-radius);
		padding: 9px 14px;
		background: var(--paper);
	}
	button:hover:enabled,
	.key,
	div[role='status'] {
		background: var(--faint);
	}
	.danger {
		color: var(--err);
	}
	button.primary {
		background: var(--primary);
		color: white;
	}
	button.primary:hover:enabled {
		background: #105540;
	}
	button:disabled {
		opacity: 0.55;
	}
	dialog {
		margin: auto;
		width: min(490px, calc(100% - 2rem));
		padding: 24px;
	}
	dialog::backdrop {
		background: #08161280;
	}
	.key,
	main > div {
		padding: 14px;
		border-radius: var(--control-radius);
	}
	.key {
		margin: 18px 0;
	}
	label {
		margin-top: 16px;
		align-items: start;
		flex-wrap: nowrap;
	}
	input {
		margin-top: 4px;
		accent-color: var(--primary);
	}
	footer {
		justify-content: end;
		margin-top: 24px;
	}
	@media (max-width: 720px) {
		article {
			display: grid;
			grid-template-columns: minmax(0, 1fr);
			justify-items: start;
		}
		article :global(svg) {
			display: none;
		}
	}
</style>

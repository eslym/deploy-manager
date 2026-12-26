<script lang="ts">
	import CredentialForm from '../../lib/components/CredentialForm.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
</script>

<CredentialForm purpose="registration" hasGrant={data.hasGrant} />

import type { Deployment } from '#lib/sdk/deployments.js';

export type Ref = { kind: 'branch' | 'tag'; name: string; commit: string };

export const refKey = (ref: Ref) => `${ref.kind}:${ref.name}`;

export function targetInput(
	refs: Ref[],
	selection: string,
	commit: string
): Pick<Deployment, 'targetKind' | 'targetName' | 'commit'> | null {
	if (selection === 'commit') {
		return /^[0-9a-f]{40}$/i.test(commit)
			? { targetKind: 'commit' as const, commit: commit.toLowerCase() }
			: null;
	}
	const ref = refs.find((ref) => refKey(ref) === selection);
	return ref ? { targetKind: ref.kind, targetName: ref.name, commit: ref.commit } : null;
}

export function targetKey(item: Pick<Deployment, 'targetKind' | 'targetName' | 'commit'>) {
	return `${item.targetKind}:${item.targetName || item.commit}`;
}

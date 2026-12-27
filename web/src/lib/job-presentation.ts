import { isJobStatus, jobResults } from '#lib/sdk/deployments.js';

type JobResult = { status: string; log?: string };

export function jobLabel({ status, log }: JobResult) {
	if (status === 'interrupted' || (status === 'failed' && /interrupted/i.test(log ?? '')))
		return 'Interrupted';
	return isJobStatus(status) ? jobResults[status] : status;
}

export function jobFailed({ status }: JobResult) {
	return status === 'failed' || status === 'interrupted';
}

export function shortCommit(commit: string) {
	return commit.slice(0, 7);
}

export function jobHref(projectId: string, deploymentId: string, jobId: string) {
	return `/dashboard/projects/${encodeURIComponent(projectId)}/deployments/${encodeURIComponent(deploymentId)}?job=${encodeURIComponent(jobId)}`;
}

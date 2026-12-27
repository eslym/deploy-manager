import type { DeploymentJob, JobStatus } from '#lib/sdk/deployments.js';

export function jobFailed(status: JobStatus | undefined) {
	return status === 'failed';
}

export function jobInterrupted(job: DeploymentJob) {
	return jobFailed(job.status) && /interrupted/i.test(job.log);
}

export function shortCommit(commit: string) {
	return commit.slice(0, 7);
}

export function jobHref(projectId: string, deploymentId: string, jobId: string) {
	return `/dashboard/projects/${encodeURIComponent(projectId)}/deployments/${encodeURIComponent(deploymentId)}?job=${encodeURIComponent(jobId)}`;
}

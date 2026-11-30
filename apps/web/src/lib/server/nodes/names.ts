/** Names shared by the desired state, the reconciler and backups. */

/** Deployments serving traffic (or crashed while still routed). */
export const LIVE_STATUSES = ['active', 'crashed'] as const;

export const isLiveStatus = (status: string): status is (typeof LIVE_STATUSES)[number] =>
	status === 'active' || status === 'crashed';

/** Deployments whose containers should exist. */
export const RUNNING_STATUSES = ['deploying', ...LIVE_STATUSES] as const;

/** Local tag for an image built from source. */
export const builtImageTag = (serviceId: string, deploymentId: string) =>
	`tramline/${serviceId}:${deploymentId}`;

export const networkName = (environmentId: string) => `tl-${environmentId}`;
export const deploymentAlias = (deploymentId: string) => `${deploymentId}.tramline.internal`;
export const containerName = (deploymentId: string, replica: number) =>
	`tl-${deploymentId}-${replica}`;

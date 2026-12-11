import type { BucketRelayResult, DesiredBucketRequest } from '@tramline/contracts';
import { randomBytes } from 'node:crypto';
import { AppError } from '../api/errors';
import { notifyNodes } from './bus';

/** How long an object browser request to a self-hosted bucket waits for its node. */
export const RELAY_TIMEOUT_MS = 30_000;

export interface RelayResponse {
	status: number;
	headers: Record<string, string>;
	body: Buffer;
}

interface Pending extends DesiredBucketRequest {
	nodeId: string;
	resolve: (response: RelayResponse) => void;
	reject: (error: Error) => void;
}

/**
 * Object browser requests to self-hosted buckets, waiting for the node that
 * runs their Garage. Like data browser queries they live only in memory:
 * they ride along in the node's desired state until the agent posts the
 * response, and are never stored.
 */
const pending = new Map<string, Pending>();

/** Has a node send a signed S3 request to a Garage container it runs, resolving with the response. */
export function relay(
	nodeId: string,
	request: Omit<DesiredBucketRequest, 'id'>,
	timeoutMs = RELAY_TIMEOUT_MS
) {
	const id = `brq_${randomBytes(12).toString('hex')}`;
	return new Promise<RelayResponse>((resolve, reject) => {
		const timer = setTimeout(() => {
			pending.delete(id);
			notifyNodes();
			reject(new AppError('conflict', "The bucket's node did not answer in time"));
		}, timeoutMs);
		pending.set(id, {
			...request,
			id,
			nodeId,
			resolve: (response) => {
				clearTimeout(timer);
				resolve(response);
			},
			reject: (error) => {
				clearTimeout(timer);
				reject(error);
			}
		});
		notifyNodes();
	});
}

/** The requests a node should send now, for its desired state. */
export function pendingBucketRequests(nodeId: string): DesiredBucketRequest[] {
	return [...pending.values()]
		.filter((r) => r.nodeId === nodeId)
		.map((r) => ({
			id: r.id,
			container: r.container,
			network: r.network,
			method: r.method,
			path: r.path,
			port: r.port,
			headers: r.headers,
			body: r.body
		}));
}

/** Delivers a node's response; responses to other nodes' requests are ignored. */
export function answerBucketRequest(nodeId: string, id: string, result: BucketRelayResult) {
	const request = pending.get(id);
	if (!request || request.nodeId !== nodeId) return false;
	pending.delete(id);
	notifyNodes();
	if (result.ok) {
		request.resolve({
			status: result.status,
			headers: result.headers,
			body: Buffer.from(result.body, 'base64')
		});
	} else request.reject(new AppError('conflict', result.error));
	return true;
}

import type {
	CronRun,
	Deployment,
	DeploymentQuery,
	LogLine,
	RedeployOptions
} from '@tramline/contracts';
import { seg, type Http } from '../http';

export const deployments = (http: Http) => ({
	getAll: (query: DeploymentQuery) => http.get<Deployment[]>('/deployments', query),
	get: (id: string) => http.get<Deployment>(`/deployments/${seg(id)}`),
	/** Queues a copy: a restart for the latest deployment, a rollback for older ones. */
	redeploy: (id: string, options: RedeployOptions = {}) =>
		http.post<Deployment>(`/deployments/${seg(id)}/redeploy`, options),
	/** Stops the deployment's containers. */
	remove: (id: string) => http.post<Deployment>(`/deployments/${seg(id)}/remove`),
	runs: (id: string) => http.get<CronRun[]>(`/deployments/${seg(id)}/runs`),
	runNow: (id: string) => http.post<CronRun>(`/deployments/${seg(id)}/runs`),
	/** The last `tail` log lines. */
	logs: (id: string, tail = 200) =>
		http.get<LogLine[]>(`/deployments/${seg(id)}/logs`, { format: 'json', tail }),
	/** Path of the server-sent events stream of this deployment's logs. */
	logsPath: (id: string) => `/deployments/${seg(id)}/logs`
});

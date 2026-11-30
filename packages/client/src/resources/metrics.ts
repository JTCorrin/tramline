import type {
	Alert,
	MetricRange,
	NodeMetrics,
	SecurityEvent,
	ServiceMetrics,
	SshFailures,
	Traffic,
	TrafficQuery
} from '@tramline/contracts';
import { seg, type Http } from '../http';

export const metrics = (http: Http) => ({
	/** A service's CPU, memory and network in an environment, summed over its replicas. */
	service: (serviceId: string, environmentId: string, range: MetricRange = '1h') =>
		http.get<ServiceMetrics>(`/services/${seg(serviceId)}/metrics`, { environmentId, range }),
	node: (nodeId: string, range: MetricRange = '1h') =>
		http.get<NodeMetrics>(`/nodes/${seg(nodeId)}/metrics`, { range }),
	/** What the service's containers tried that containment blocked, over the last week. */
	security: (serviceId: string, environmentId: string) =>
		http.get<SecurityEvent[]>(`/services/${seg(serviceId)}/security`, { environmentId }),
	/** Who reached the service and how it answered; owners and admins only. */
	traffic: (serviceId: string, query: Partial<TrafficQuery> & { environmentId: string }) =>
		http.get<Traffic>(
			`/services/${seg(serviceId)}/traffic`,
			Object.fromEntries(
				Object.entries(query)
					.filter(([, value]) => value !== undefined && value !== '')
					.map(([key, value]) => [key, String(value)])
			)
		),
	/** Failed SSH logins on a node over the last day; install admins only. */
	ssh: (nodeId: string) => http.get<SshFailures>(`/nodes/${seg(nodeId)}/ssh`),
	/** Open alerts, and those resolved in the last day. */
	alerts: () => http.get<Alert[]>('/alerts')
});

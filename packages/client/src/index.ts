import { createHttp, type ClientOptions } from './http';
import { backups } from './resources/backups';
import { data } from './resources/data';
import { deployments } from './resources/deployments';
import { docs } from './resources/docs';
import { domains } from './resources/domains';
import { environments } from './resources/environments';
import { guides, nodesGuides } from './resources/guides';
import { github } from './resources/github';
import { install } from './resources/install';
import { adapters } from './resources/adapters';
import { invites } from './resources/invites';
import { metrics } from './resources/metrics';
import { nodes } from './resources/nodes';
import { pools } from './resources/pools';
import { oidc } from './resources/oidc';
import { projects } from './resources/projects';
import { publicAccess } from './resources/public-access';
import { services } from './resources/services';
import { templates } from './resources/templates';
import { updates } from './resources/updates';
import { tokens } from './resources/tokens';
import { variables } from './resources/variables';

export { ApiError, createHttp, type ClientOptions, type Http, type Query } from './http';
export { defineResource, type Resource } from './resource';
export type { InstallAdmin } from './resources/install';
export type { Invite } from './resources/invites';

export function createClient(options: ClientOptions) {
	const http = createHttp(options);
	return {
		projects: projects(http),
		environments: environments(http),
		services: services(http),
		templates: templates(http),
		updates: updates(http),
		variables: variables(http),
		deployments: deployments(http),
		nodes: nodes(http),
		pools: pools(http),
		metrics: metrics(http),
		adapters: adapters(http),
		publicAccess: publicAccess(http),
		github: github(http),
		backups: backups(http),
		docs: docs(http),
		guides: guides(http),
		nodesGuides: nodesGuides(http),
		domains: domains(http),
		data: data(http),
		tokens: tokens(http),
		oidc: oidc(http),
		install: install(http),
		invites: invites(http)
	};
}

export type TramlineClient = ReturnType<typeof createClient>;

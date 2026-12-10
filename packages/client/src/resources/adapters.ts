import type {
	AdapterAccount,
	AdapterInfo,
	AdapterOffer,
	AdapterRegion,
	CreateAdapterAccount,
	LeftoverMachine,
	Placement,
	PlacementRequest,
	ProviderNodeCreated,
	ProvisioningNode,
	ProvisionNode,
	UpdateAdapterAccount
} from '@tramline/contracts';
import { seg, type Http } from '../http';

/** Compute adapters, and the install's accounts with them (install admins only). */
export const adapters = (http: Http) => ({
	getAll: () => http.get<AdapterInfo[]>('/adapters'),
	accounts: () => http.get<AdapterAccount[]>('/adapter-accounts'),
	connect: (input: CreateAdapterAccount) => http.post<AdapterAccount>('/adapter-accounts', input),
	updateAccount: (id: string, input: UpdateAdapterAccount) =>
		http.patch<AdapterAccount>(`/adapter-accounts/${seg(id)}`, input),
	removeAccount: (id: string) => http.delete<void>(`/adapter-accounts/${seg(id)}`),
	/** "Test connection". */
	test: (id: string) => http.post<{ ok: true }>(`/adapter-accounts/${seg(id)}/test`),
	regions: (id: string) => http.get<AdapterRegion[]>(`/adapter-accounts/${seg(id)}/regions`),
	/** Regions the account's object storage can make buckets in. */
	storageRegions: (id: string) =>
		http.get<AdapterRegion[]>(`/adapter-accounts/${seg(id)}/storage-regions`),
	offers: (id: string, region: string) =>
		http.get<AdapterOffer[]>(`/adapter-accounts/${seg(id)}/regions/${seg(region)}/offers`),
	/** Creates a machine with an account; it appears as a node once it enrolls. */
	provision: (input: ProvisionNode) => http.post<ProviderNodeCreated>('/nodes/provision', input),
	provisioning: () => http.get<ProvisioningNode[]>('/nodes/provisioning'),
	/** Machines with Tramline's tag that no node accounts for. */
	leftovers: (id: string) => http.get<LeftoverMachine[]>(`/adapter-accounts/${seg(id)}/leftovers`),
	destroyLeftover: (id: string, machine: string) =>
		http.delete<void>(`/adapter-accounts/${seg(id)}/leftovers/${seg(machine)}`),
	/** Where a workload could run, and what each option costs a month. */
	placement: (input: PlacementRequest) => http.post<Placement>('/placement', input),
	/** Destroys a machine that hasn't enrolled. */
	cancel: (id: string) => http.delete<void>(`/nodes/provisioning/${seg(id)}`)
});

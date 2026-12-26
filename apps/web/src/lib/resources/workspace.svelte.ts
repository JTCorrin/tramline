import { goto } from '$app/navigation';
import { page } from '$app/state';
import { ApiError, api } from '#lib/api.js';
import { reportError } from '#lib/forms.js';
import { BUCKET_KEY_VARIABLES, BUCKET_VARIABLES } from '@tramline/contracts';
import type {
	Canvas,
	Environment,
	Project,
	ProjectEvent,
	StagedChanges
} from '@tramline/contracts';

export interface WorkspaceInit {
	project: Project;
	environments: Environment[];
	environmentId: string;
	canvas: Canvas;
	changes: StagedChanges;
}

const BUILTINS = [
	'TRAMLINE_PRIVATE_DOMAIN',
	'TRAMLINE_SERVICE_NAME',
	'TRAMLINE_ENVIRONMENT_NAME',
	'PORT'
];

/**
 * Client state for one open project: the selected environment, its canvas and
 * staged changes, kept live through the project's server-sent events.
 *
 * Panels that load their own data watch `version`, which increments whenever
 * the server reports a change in this project.
 */
export class Workspace {
	readonly project: Project;
	environments = $state<Environment[]>([]);
	environmentId = $state('');
	/** The service open in the side panel; mirrored to `?service=` for deep links. */
	selectedServiceId = $state<string | null>(null);
	canvas = $state<Canvas>()!;
	changes = $state<StagedChanges>()!;
	version = $state(0);
	deploying = $state(false);

	#client = api();
	#refreshTimer: ReturnType<typeof setTimeout> | undefined;
	/** A refresh the network cut short, tried again after a growing pause. */
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#retries = 0;
	/** What's shown may be behind: a refresh failed, or events came while the stream was down. */
	#behind = false;
	/** The same for the list of environments. */
	#environmentsBehind = false;

	constructor(init: WorkspaceInit) {
		this.project = init.project;
		this.environments = init.environments;
		this.environmentId = init.environmentId;
		this.selectedServiceId = page.url.searchParams.get('service');
		this.canvas = init.canvas;
		this.changes = init.changes;
	}

	get selectedService() {
		return this.canvas.services.find((svc) => svc.id === this.selectedServiceId);
	}

	selectService(serviceId: string | null) {
		this.selectedServiceId = serviceId;
		this.setSearch({ service: serviceId });
	}

	get environment() {
		return this.environments.find((env) => env.id === this.environmentId)!;
	}

	/** Subscribes to project events; returns the unsubscribe function. */
	connect() {
		const source = new EventSource(
			`/api/v1/events?projectId=${encodeURIComponent(this.project.id)}`
		);
		source.onmessage = (message) => this.#onEvent(JSON.parse(message.data) as ProjectEvent);
		// the browser reconnects a dropped stream by itself, but the events sent meanwhile are lost:
		// catch up once it's back
		let dropped = false;
		source.onerror = () => (dropped = true);
		source.onopen = () => {
			if (!dropped) return;
			dropped = false;
			this.#behind = this.#environmentsBehind = true;
			void this.refresh();
		};
		return () => {
			clearTimeout(this.#refreshTimer);
			clearTimeout(this.#retryTimer);
			this.#refreshTimer = this.#retryTimer = undefined;
			source.close();
		};
	}

	#onEvent(event: ProjectEvent) {
		// a guide is only on the canvas: nothing in the panels changed
		if (event.type !== 'guides') this.version++;
		if (event.type === 'environments') this.refreshEnvironments();
		if (event.environmentId && event.environmentId !== this.environmentId) return;
		// coalesce bursts (e.g. a deploy publishes several events)
		clearTimeout(this.#refreshTimer);
		this.#refreshTimer = setTimeout(() => this.refresh(), 50);
	}

	async refresh() {
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		if (this.#environmentsBehind) {
			await this.refreshEnvironments();
			// the network is still down, and it looks again shortly
			if (this.#environmentsBehind) return;
		}
		const id = this.environmentId;
		try {
			const [canvas, changes] = await Promise.all([
				this.#client.environments.canvas(id),
				this.#client.environments.changes(id)
			]);
			// ignore responses for an environment we have since switched away from
			if (id !== this.environmentId) return;
			this.canvas = canvas;
			this.changes = changes;
			this.#retries = 0;
			if (this.#behind) {
				this.#behind = false;
				// panels reload what they may have missed too
				this.version++;
			}
		} catch (error) {
			if (error instanceof ApiError) {
				reportError(error);
				return;
			}
			// the network failed (a blip, a laptop waking): never stay behind, look again shortly
			this.#behind = true;
			this.#retry();
		}
	}

	#retry() {
		clearTimeout(this.#retryTimer);
		const wait = Math.min(1_000 * 2 ** this.#retries++, 30_000);
		this.#retryTimer = setTimeout(() => void this.refresh(), wait);
	}

	/** Reloads the list; if the network fails, the next `refresh` tries it again. */
	async refreshEnvironments() {
		this.#environmentsBehind = false;
		try {
			this.environments = await this.#client.environments.getAll({ projectId: this.project.id });
		} catch (error) {
			if (error instanceof ApiError) reportError(error);
			else {
				this.#behind = this.#environmentsBehind = true;
				this.#retry();
			}
			return;
		}
		if (!this.environments.some((env) => env.id === this.environmentId) && this.environments[0]) {
			await this.selectEnvironment(this.environments[0].id);
		}
	}

	/**
	 * Shows an environment that was just created. It's added from the answer to
	 * creating it: loading the list again could fail, though the environment is there.
	 */
	async openEnvironment(environment: Environment) {
		this.environments = [
			...this.environments.filter((env) => env.id !== environment.id),
			environment
		];
		await this.selectEnvironment(environment.id);
	}

	async selectEnvironment(id: string) {
		this.environmentId = id;
		this.setSearch({ env: id });
		await this.refresh();
		this.version++;
	}

	/** Edits still on their way to the server; deploy and discard wait for them. */
	// bookkeeping only, never rendered, so it doesn't need to be reactive
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	#pending = new Set<Promise<unknown>>();

	/** Registers a staging request so a deploy started meanwhile includes it. */
	track<T>(request: Promise<T>): Promise<T> {
		this.#pending.add(request);
		const done = () => this.#pending.delete(request);
		request.then(done, done);
		return request;
	}

	async #settled() {
		while (this.#pending.size) await Promise.allSettled([...this.#pending]);
	}

	async deploy() {
		this.deploying = true;
		try {
			await this.#settled();
			await this.#client.environments.deploy(this.environmentId);
			await this.refresh();
		} finally {
			this.deploying = false;
		}
	}

	async discard() {
		await this.#settled();
		await this.#client.environments.discard(this.environmentId);
		await this.refresh();
	}

	/**
	 * Completions for `${{ … }}` in a variable value: the service's own keys and
	 * builtins, `shared.*`, and every other service's keys.
	 */
	async referenceSuggestions(serviceId: string | null) {
		const environmentId = this.environmentId;
		const services = this.canvas.services;
		const [shared, ...perService] = await Promise.all([
			this.#client.variables.getAll({ environmentId }),
			...services.map((svc) => this.#client.variables.getAll({ environmentId, serviceId: svc.id }))
		]);
		// throwaway deduplication set, never rendered directly
		// eslint-disable-next-line svelte/prefer-svelte-reactivity
		const suggestions = new Set<string>();
		services.forEach((svc, i) => {
			const keys = [...perService[i]!.map((v) => v.key), ...BUILTINS];
			for (const key of keys) suggestions.add(svc.id === serviceId ? key : `${svc.name}.${key}`);
			// a bucket's variables, and a key of the service's own to it
			if (svc.kind === 'bucket' && svc.id !== serviceId) {
				for (const key of [...BUCKET_VARIABLES, ...BUCKET_KEY_VARIABLES]) {
					suggestions.add(`${svc.name}.${key}`);
				}
			}
		});
		for (const variable of shared) suggestions.add(`shared.${variable.key}`);
		return [...suggestions];
	}

	/** Shallow URL update; does not rerun load functions. */
	setSearch(params: Record<string, string | null>) {
		// a throwaway copy for building the next URL, not reactive state
		// eslint-disable-next-line svelte/prefer-svelte-reactivity
		const url = new URL(page.url.href);
		for (const [key, value] of Object.entries(params)) {
			if (value === null) url.searchParams.delete(key);
			else url.searchParams.set(key, value);
		}
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- same route, new query
		goto(url, { state: page.state, shallow: true, replace: true });
	}
}

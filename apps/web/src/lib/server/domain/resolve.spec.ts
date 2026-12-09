import { describe, expect, it } from 'vitest';
import { referencedServices, resolveVariables } from './resolve';

const svc = (name: string, variables: Record<string, string>, builtins = {}) => ({
	id: `id_${name}`,
	name,
	variables,
	builtins
});

describe('references to a bucket', () => {
	const bucket = {
		...svc('Files', {}),
		bucket: { S3_BUCKET: 'tl-x-y', S3_ENDPOINT: 'http://files:3900' }
	};

	it("gives each service its own key's stand-in, secret wherever it's copied", () => {
		const { variables, sensitive, missing } = resolveVariables({
			shared: {},
			services: [
				bucket,
				svc('api', { BUCKET: '${{Files.S3_BUCKET}}', KEY: '${{Files.S3_ACCESS_KEY_ID}}' }),
				svc('worker', { SECRET: '${{Files.S3_SECRET_ACCESS_KEY}}', COPY: '${{api.KEY}}' })
			]
		});
		expect(variables.get('id_api')).toEqual({
			BUCKET: 'tl-x-y',
			KEY: 'tl-bucket-key:id_Files:id_api:access'
		});
		expect(variables.get('id_worker')).toEqual({
			SECRET: 'tl-bucket-key:id_Files:id_worker:secret',
			// a copy of another service's variable is that service's key
			COPY: 'tl-bucket-key:id_Files:id_api:access'
		});
		expect([...sensitive.get('id_api')!]).toEqual(['KEY']);
		expect([...sensitive.get('id_worker')!].sort()).toEqual(['COPY', 'SECRET']);
		expect(missing).toEqual([]);
	});

	it('has no key for a shared variable, or for anything but a bucket', () => {
		const { variables, missing } = resolveVariables({
			shared: { KEY: '${{Files.S3_ACCESS_KEY_ID}}' },
			services: [
				bucket,
				svc('Other', {}),
				svc('api', { A: '${{shared.KEY}}', B: '${{Other.S3_ACCESS_KEY_ID}}' })
			]
		});
		expect(variables.get('id_api')).toEqual({ A: '', B: '' });
		expect(missing.map((m) => m.reference).sort()).toEqual([
			'Files.S3_ACCESS_KEY_ID',
			'Other.S3_ACCESS_KEY_ID'
		]);
	});
});

describe('resolveVariables', () => {
	it('resolves self, shared, cross-service and builtin references', () => {
		const { variables, missing } = resolveVariables({
			shared: { REGION: 'eu' },
			services: [
				svc(
					'Postgres',
					{ USER: 'pg', URL: 'postgres://${{USER}}@${{ TRAMLINE_PRIVATE_DOMAIN }}' },
					{ TRAMLINE_PRIVATE_DOMAIN: 'postgres.production.tramline.internal' }
				),
				svc('api', { DATABASE_URL: '${{Postgres.URL}}', AREA: '${{shared.REGION}}-1' })
			]
		});

		expect(variables.get('id_api')).toEqual({
			DATABASE_URL: 'postgres://pg@postgres.production.tramline.internal',
			AREA: 'eu-1'
		});
		expect(variables.get('id_Postgres')).toMatchObject({
			URL: 'postgres://pg@postgres.production.tramline.internal'
		});
		expect(missing).toEqual([]);
	});

	it('turns unknown references into empty strings and reports them', () => {
		const { variables, missing } = resolveVariables({
			shared: {},
			services: [svc('api', { URL: 'x${{Redis.URL}}y' })]
		});
		expect(variables.get('id_api')).toEqual({ URL: 'xy' });
		expect(missing).toEqual([{ serviceId: 'id_api', key: 'URL', reference: 'Redis.URL' }]);
	});

	it('rejects reference cycles with the loop in the message', () => {
		expect(() =>
			resolveVariables({
				shared: {},
				services: [svc('a', { X: '${{b.Y}}' }), svc('b', { Y: '${{a.X}}' })]
			})
		).toThrowError(/loop: a\.X → b\.Y → a\.X/);
	});
});

describe('referencedServices', () => {
	it('lists other services, ignoring self and shared', () => {
		expect(
			referencedServices(
				{ A: '${{Postgres.URL}} ${{Redis.URL}}', B: '${{shared.X}} ${{api.Y}} ${{Z}}' },
				'api'
			)
		).toEqual(new Set(['Postgres', 'Redis']));
	});
});

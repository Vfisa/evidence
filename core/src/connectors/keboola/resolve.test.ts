import { afterEach, describe, expect, it, vi } from 'vitest';
import { keboolaConnectionSchema } from './connection-schema';
import { clearKeboolaDiscoveryCache, readKeboolaToken, resolveKeboolaCredentials } from './resolve';

const parse = (extra: Record<string, unknown> = {}) =>
	keboolaConnectionSchema.parse({ type: 'keboola', ...extra });

// Variables a data app with Storage access gets.
const dataAppEnv = {
	KBC_URL: 'https://connection.keboola.com/',
	KBC_TOKEN: 'tok-env',
	BRANCH_ID: '101',
	WORKSPACE_ID: '202',
	QUERY_SERVICE_URL: 'https://query.keboola.com/'
};

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});

afterEach(() => clearKeboolaDiscoveryCache());

describe('keboolaConnectionSchema', () => {
	it('accepts a bare `type: keboola` with defaults', () => {
		expect(parse()).toEqual({
			type: 'keboola',
			backend: 'auto',
			buckets: [],
			timeout_seconds: 300
		});
	});

	it('coerces numeric IDs written unquoted in YAML', () => {
		expect(parse({ branch_id: 101, workspace_id: '202' })).toMatchObject({
			branch_id: '101',
			workspace_id: '202'
		});
	});

	it('rejects a non-numeric branch ID and an unknown backend', () => {
		expect(() => parse({ branch_id: 'default' })).toThrow(/numeric/);
		expect(() => parse({ backend: 'redshift' })).toThrow();
	});
});

describe('resolveKeboolaCredentials', () => {
	it('fills every field from the data app variables', async () => {
		const creds = await resolveKeboolaCredentials(parse({ backend: 'snowflake' }), {
			env: dataAppEnv
		});
		expect(creds).toEqual({
			backend: 'snowflake',
			queryServiceUrl: 'https://query.keboola.com',
			kbcUrl: 'https://connection.keboola.com',
			token: { value: 'tok-env' },
			branchId: '101',
			workspaceId: '202',
			buckets: [],
			timeoutMs: 300_000
		});
	});

	it('prefers the rotating token file and the workspace manifest', async () => {
		const files: Record<string, string> = {
			'/run/token': 'tok-file\n',
			'/run/manifest.json': JSON.stringify({
				workspaceId: 303,
				governed: false
			})
		};
		const creds = await resolveKeboolaCredentials(parse({ backend: 'snowflake' }), {
			env: {
				...dataAppEnv,
				STORAGE_API_TOKEN_PATH: '/run/token',
				KBC_WORKSPACE_MANIFEST_PATH: '/run/manifest.json'
			},
			readFile: async (p) => files[p]
		});
		expect(creds.token).toEqual({ path: '/run/token' });
		expect(creds.workspaceId).toBe('303');
		expect(await readKeboolaToken(creds.token, async (p) => files[p])).toBe('tok-file');
	});

	it('lets connection.yaml values win over the environment', async () => {
		const creds = await resolveKeboolaCredentials(
			parse({
				backend: 'bigquery',
				token: 'tok-yaml',
				branch_id: 1,
				workspace_id: 2,
				query_service_url: 'https://qs.example'
			}),
			{ env: dataAppEnv }
		);
		expect(creds).toMatchObject({
			backend: 'bigquery',
			token: { value: 'tok-yaml' },
			branchId: '1',
			workspaceId: '2',
			queryServiceUrl: 'https://qs.example'
		});
	});

	it('discovers the Query Service URL and the backend from the Storage API, once', async () => {
		const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
			const u = String(url);
			if (u.endsWith('/v2/storage/?exclude=components')) {
				return json({
					services: [{ id: 'query', url: 'https://query.discovered.com/' }]
				});
			}
			if (u.endsWith('/v2/storage/tokens/verify')) {
				return json({ owner: { defaultBackend: 'bigquery' } });
			}
			return json({}, 404);
		});
		const env = { ...dataAppEnv, QUERY_SERVICE_URL: undefined };
		const deps = { env, fetch: fetchMock as unknown as typeof fetch };

		const first = await resolveKeboolaCredentials(parse(), deps);
		const second = await resolveKeboolaCredentials(parse(), deps);

		expect(first.queryServiceUrl).toBe('https://query.discovered.com');
		expect(first.backend).toBe('bigquery');
		expect(second).toEqual(first);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const verifyCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/tokens/verify'));
		expect(verifyCall?.[1]).toMatchObject({
			headers: { 'X-StorageApi-Token': 'tok-env' }
		});
	});

	it('does not cache a failed lookup', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(json({}, 503))
			.mockResolvedValueOnce(json({ owner: { defaultBackend: 'snowflake' } }));
		const deps = {
			env: dataAppEnv,
			fetch: fetchMock as unknown as typeof fetch
		};
		await expect(resolveKeboolaCredentials(parse(), deps)).rejects.toThrow(/HTTP 503/);
		expect((await resolveKeboolaCredentials(parse(), deps)).backend).toBe('snowflake');
	});

	it('rejects an unsupported project backend', async () => {
		const fetchMock = vi.fn(async () => json({ owner: { defaultBackend: 'synapse' } }));
		await expect(
			resolveKeboolaCredentials(parse(), {
				env: dataAppEnv,
				fetch: fetchMock as unknown as typeof fetch
			})
		).rejects.toThrow(/"synapse" is not supported/);
	});

	it('explains what is missing outside a data app', async () => {
		const run = (env: Record<string, string | undefined>) =>
			resolveKeboolaCredentials(parse({ backend: 'snowflake' }), { env });
		await expect(run({})).rejects.toThrow(/no Storage API token/);
		await expect(run({ KBC_TOKEN: 't' })).rejects.toThrow(/no branch/);
		await expect(run({ KBC_TOKEN: 't', BRANCH_ID: '1' })).rejects.toThrow(/no workspace/);
		await expect(run({ KBC_TOKEN: 't', BRANCH_ID: '1', WORKSPACE_ID: '2' })).rejects.toThrow(
			/no Query Service URL/
		);
		await expect(run({ KBC_TOKEN: 't', BRANCH_ID: 'default', WORKSPACE_ID: '2' })).rejects.toThrow(
			/must be numeric/
		);
	});

	it('fails readably on an empty token file', async () => {
		await expect(readKeboolaToken({ path: '/t' }, async () => '  \n')).rejects.toThrow(/is empty/);
	});
});

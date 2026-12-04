import { readFile as fsReadFile } from 'node:fs/promises';
import type { KeboolaConnection, KeboolaBackend } from './connection-schema';
import type { KeboolaCredentials } from './credentials';

export type KeboolaResolveDeps = {
	env?: Record<string, string | undefined>;
	readFile?: (path: string) => Promise<string>;
	fetch?: typeof fetch;
};

const DATA_APP_HINT =
	'In a Keboola data app, turn on Storage access (Advanced Settings → Storage Access) and redeploy.';

const trimSlash = (url: string) => url.replace(/\/+$/, '');

// One data app talks to one project, so discovered values are cached per stack + token.
const discoveryCache = new Map<string, Promise<string>>();

/** Clear cached Query Service URLs and backends (tests, or after a config change). */
export function clearKeboolaDiscoveryCache(): void {
	discoveryCache.clear();
}

function cached(key: string, load: () => Promise<string>): Promise<string> {
	const hit = discoveryCache.get(key);
	if (hit) return hit;
	const promise = load();
	discoveryCache.set(key, promise);
	// A failed lookup must not stick: drop it so the next query retries.
	promise.catch(() => {
		if (discoveryCache.get(key) === promise) discoveryCache.delete(key);
	});
	return promise;
}

/** Read the Storage API token now — from the file when the source is a path. */
export async function readKeboolaToken(
	token: KeboolaCredentials['token'],
	readFile: (path: string) => Promise<string> = (p) => fsReadFile(p, 'utf-8')
): Promise<string> {
	if ('value' in token) return token.value;
	let raw: string;
	try {
		raw = await readFile(token.path);
	} catch (e) {
		throw new Error(
			`Keboola: cannot read the Storage API token file ${token.path}: ${(e as Error).message}`
		);
	}
	const value = raw.trim();
	if (!value) throw new Error(`Keboola: the Storage API token file ${token.path} is empty.`);
	return value;
}

async function readWorkspaceId(
	env: Record<string, string | undefined>,
	readFile: (path: string) => Promise<string>
): Promise<string | undefined> {
	const manifestPath = env.KBC_WORKSPACE_MANIFEST_PATH;
	if (manifestPath) {
		let manifest: unknown;
		try {
			manifest = JSON.parse(await readFile(manifestPath));
		} catch (e) {
			throw new Error(
				`Keboola: cannot read the workspace manifest ${manifestPath}: ${(e as Error).message}`
			);
		}
		const id = (manifest as { workspaceId?: unknown } | null)?.workspaceId;
		if (typeof id === 'string' || typeof id === 'number') return String(id);
		throw new Error(`Keboola: the workspace manifest ${manifestPath} has no workspaceId.`);
	}
	return env.WORKSPACE_ID?.trim() || undefined;
}

async function getJson(
	fetchFn: typeof fetch,
	url: string,
	headers: Record<string, string>,
	what: string
): Promise<unknown> {
	let res: Response;
	try {
		res = await fetchFn(url, { headers });
	} catch (e) {
		throw new Error(`Keboola: ${what} failed: ${(e as Error).message}`);
	}
	if (!res.ok) {
		const status = res.status === 401 ? '401 (the Storage API token was rejected)' : res.status;
		throw new Error(`Keboola: ${what} failed with HTTP ${status}.`);
	}
	return res.json();
}

/** Query Service URL from the Storage API index (`services[id=query]`). */
function discoverQueryServiceUrl(fetchFn: typeof fetch, kbcUrl: string): Promise<string> {
	return cached(`qs|${kbcUrl}`, async () => {
		const index = (await getJson(
			fetchFn,
			`${kbcUrl}/v2/storage/?exclude=components`,
			{},
			'looking up the Query Service URL'
		)) as { services?: { id?: string; url?: string }[] };
		const url = index.services?.find((s) => s.id === 'query')?.url;
		if (!url) {
			throw new Error(
				`Keboola: the Storage API at ${kbcUrl} lists no Query Service. Set query_service_url in connection.yaml.`
			);
		}
		return trimSlash(url);
	});
}

/** Project default backend from the token's owner (`/v2/storage/tokens/verify`). */
function detectBackend(
	fetchFn: typeof fetch,
	kbcUrl: string,
	token: string
): Promise<KeboolaBackend> {
	return cached(`backend|${kbcUrl}|${token}`, async () => {
		const verify = (await getJson(
			fetchFn,
			`${kbcUrl}/v2/storage/tokens/verify`,
			{ 'X-StorageApi-Token': token },
			'detecting the project backend'
		)) as { owner?: { defaultBackend?: string } };
		const backend = verify.owner?.defaultBackend?.toLowerCase();
		if (backend === 'snowflake' || backend === 'bigquery') return backend;
		throw new Error(
			`Keboola: the project backend ${JSON.stringify(backend ?? null)} is not supported. Set backend: snowflake or backend: bigquery in connection.yaml.`
		);
	}) as Promise<KeboolaBackend>;
}

/**
 * Config layer → execution layer. Fills each unset field from the data app's
 * injected variables, then looks up what is still unknown (the Query Service
 * URL, an `auto` backend) from the Storage API, cached per process.
 */
export async function resolveKeboolaCredentials(
	config: KeboolaConnection,
	deps: KeboolaResolveDeps = {}
): Promise<KeboolaCredentials> {
	const env = deps.env ?? process.env;
	const readFile = deps.readFile ?? ((p: string) => fsReadFile(p, 'utf-8'));
	const fetchFn = deps.fetch ?? fetch;

	const kbcUrlRaw = config.kbc_url || env.KBC_URL?.trim();
	const kbcUrl = kbcUrlRaw ? trimSlash(kbcUrlRaw) : undefined;

	let token: KeboolaCredentials['token'];
	if (config.token) token = { value: config.token };
	else if (env.STORAGE_API_TOKEN_PATH) token = { path: env.STORAGE_API_TOKEN_PATH };
	else if (env.KBC_TOKEN?.trim()) token = { value: env.KBC_TOKEN.trim() };
	else {
		throw new Error(
			`Keboola: no Storage API token. Set token in connection.yaml (e.g. token: \${KBC_TOKEN}), or run in a data app. ${DATA_APP_HINT}`
		);
	}

	const branchId = config.branch_id || env.BRANCH_ID?.trim();
	if (!branchId) {
		throw new Error(`Keboola: no branch. Set branch_id in connection.yaml. ${DATA_APP_HINT}`);
	}
	if (!/^\d+$/.test(branchId)) {
		throw new Error(`Keboola: branch ID must be numeric, got ${JSON.stringify(branchId)}.`);
	}

	const workspaceId = config.workspace_id || (await readWorkspaceId(env, readFile));
	if (!workspaceId) {
		throw new Error(`Keboola: no workspace. Set workspace_id in connection.yaml. ${DATA_APP_HINT}`);
	}

	const queryServiceRaw = config.query_service_url || env.QUERY_SERVICE_URL?.trim();
	let queryServiceUrl: string;
	if (queryServiceRaw) queryServiceUrl = trimSlash(queryServiceRaw);
	else if (kbcUrl) queryServiceUrl = await discoverQueryServiceUrl(fetchFn, kbcUrl);
	else {
		throw new Error(
			`Keboola: no Query Service URL. Set query_service_url or kbc_url in connection.yaml. ${DATA_APP_HINT}`
		);
	}

	let backend: KeboolaBackend;
	if (config.backend !== 'auto') backend = config.backend;
	else if (kbcUrl)
		backend = await detectBackend(fetchFn, kbcUrl, await readKeboolaToken(token, readFile));
	else {
		throw new Error(
			'Keboola: cannot detect the project backend without kbc_url. Set kbc_url, or set backend: snowflake or backend: bigquery.'
		);
	}

	return {
		backend,
		queryServiceUrl,
		...(kbcUrl ? { kbcUrl } : {}),
		token,
		branchId,
		workspaceId,
		buckets: config.buckets,
		timeoutMs: config.timeout_seconds * 1000
	};
}

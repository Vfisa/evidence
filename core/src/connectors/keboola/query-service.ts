/**
 * Minimal Keboola Query Service client: submit a job, poll it, page through the
 * results. Plain `fetch`, so the CLI binary needs no Keboola SDK.
 *
 * Endpoints (same as @keboola/api-client's queryService client):
 *   POST /api/v1/branches/{branchId}/workspaces/{workspaceId}/queries
 *   GET  /api/v1/queries/{queryJobId}
 *   GET  /api/v1/queries/{queryJobId}/{statementId}/results?offset&pageSize
 *   POST /api/v1/queries/{queryJobId}/cancel
 */

export type QueryServiceColumn = {
	name: string;
	type: string;
	nullable?: boolean;
	length?: number;
};

export type QueryServiceResult = {
	columns: QueryServiceColumn[];
	/** Rows as arrays of cells; Query Service sends every non-null cell as a string. */
	data: (string | null)[][];
};

export type QueryServiceRequest = {
	baseUrl: string;
	branchId: string;
	workspaceId: string;
	sql: string;
	/** Credential headers, resolved before every HTTP call (tokens can rotate). */
	headers: () => Promise<Record<string, string>>;
	timeoutMs: number;
	fetch?: typeof fetch;
	pageSize?: number;
	/** Poll interval bounds; the interval doubles from min to max. */
	pollMinMs?: number;
	pollMaxMs?: number;
};

/** HTTP-level failure of a Query Service call. */
export class QueryServiceError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = 'QueryServiceError';
		this.status = status;
	}
}

/**
 * Query Service refused the query on a workspace governed by Keboola
 * row-level security (403, exception "Row-level security does not allow this query").
 */
export class RowLevelSecurityError extends QueryServiceError {
	constructor(message: string) {
		super(message, 403);
		this.name = 'RowLevelSecurityError';
	}
}

type JobStatus = 'created' | 'enqueued' | 'processing' | 'completed' | 'failed' | 'canceled';

type QueryJob = {
	queryJobId: string;
	status: JobStatus;
	cancellationReason?: string;
	statements: { id: string; status: string; error?: string }[];
};

type ResultsPage = {
	status: string;
	message?: string;
	columns?: QueryServiceColumn[];
	data?: (string | null)[][];
};

const DEFAULT_PAGE_SIZE = 5_000;
const DEFAULT_POLL_MIN_MS = 100;
const DEFAULT_POLL_MAX_MS = 1_000;
const GET_RETRIES = 3;
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorText(body: unknown): string | undefined {
	if (!body || typeof body !== 'object') return undefined;
	const b = body as Record<string, unknown>;
	for (const key of ['exception', 'error', 'message']) {
		if (typeof b[key] === 'string' && b[key]) return b[key] as string;
	}
	return undefined;
}

async function toError(res: Response, what: string): Promise<QueryServiceError> {
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		body = undefined;
	}
	const detail = errorText(body);
	if (res.status === 403 && detail && /row-level security/i.test(detail)) {
		return new RowLevelSecurityError(detail);
	}
	if (res.status === 401) {
		return new QueryServiceError(
			`Keboola rejected the Storage API token while ${what}.${detail ? ` ${detail}` : ''}`,
			401
		);
	}
	return new QueryServiceError(
		`Keboola Query Service: ${what} failed with HTTP ${res.status}${detail ? `: ${detail}` : '.'}`,
		res.status
	);
}

export async function runQueryServiceQuery(req: QueryServiceRequest): Promise<QueryServiceResult> {
	const fetchFn = req.fetch ?? fetch;
	const base = req.baseUrl.replace(/\/+$/, '');
	const pageSize = req.pageSize ?? DEFAULT_PAGE_SIZE;
	const pollMax = req.pollMaxMs ?? DEFAULT_POLL_MAX_MS;
	const deadline = Date.now() + req.timeoutMs;

	const call = async (method: 'GET' | 'POST', path: string, what: string, body?: unknown) => {
		// Only GETs are retried: a repeated submit would start a second job.
		const attempts = method === 'GET' ? GET_RETRIES : 1;
		for (let attempt = 1; ; attempt++) {
			let res: Response;
			try {
				res = await fetchFn(`${base}${path}`, {
					method,
					headers: {
						Accept: 'application/json',
						...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
						...(await req.headers())
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) })
				});
			} catch (e) {
				if (attempt < attempts) {
					await sleep(200 * attempt);
					continue;
				}
				throw new QueryServiceError(
					`Keboola Query Service: ${what} failed: ${(e as Error).message}`,
					0
				);
			}
			if (res.ok) return res.json() as Promise<unknown>;
			if (attempt < attempts && TRANSIENT_STATUSES.has(res.status)) {
				await sleep(200 * attempt);
				continue;
			}
			throw await toError(res, what);
		}
	};

	const submitted = (await call(
		'POST',
		`/api/v1/branches/${encodeURIComponent(req.branchId)}/workspaces/${encodeURIComponent(req.workspaceId)}/queries`,
		'submitting the query',
		{ statements: [req.sql], transactional: false }
	)) as { queryJobId?: string };
	const jobId = submitted.queryJobId;
	if (!jobId) throw new QueryServiceError('Keboola Query Service returned no queryJobId.', 0);
	const jobPath = `/api/v1/queries/${encodeURIComponent(jobId)}`;

	let interval = req.pollMinMs ?? DEFAULT_POLL_MIN_MS;
	let job: QueryJob;
	for (;;) {
		job = (await call('GET', jobPath, 'checking the query status')) as QueryJob;
		if (job.status === 'completed' || job.status === 'failed' || job.status === 'canceled') break;
		if (Date.now() + interval > deadline) {
			// Best effort: free the warehouse; the timeout error is what matters.
			await call('POST', `${jobPath}/cancel`, 'cancelling the query', {}).catch(() => {});
			throw new QueryServiceError(
				`Keboola query timed out after ${Math.round(req.timeoutMs / 1000)}s and was cancelled.`,
				0
			);
		}
		await sleep(interval);
		interval = Math.min(interval * 2, pollMax);
	}

	if (job.status !== 'completed') {
		const failed = job.statements.find((s) => s.error);
		const reason = failed?.error ?? job.cancellationReason ?? `query job ${job.status}`;
		throw new QueryServiceError(reason, 0);
	}

	const statement = job.statements[0];
	if (!statement) throw new QueryServiceError('Keboola Query Service returned no statement.', 0);
	const resultsPath = `${jobPath}/${encodeURIComponent(statement.id)}/results`;

	let columns: QueryServiceColumn[] | undefined;
	const data: (string | null)[][] = [];
	for (let offset = 0; ; offset += pageSize) {
		const page = (await call(
			'GET',
			`${resultsPath}?offset=${offset}&pageSize=${pageSize}`,
			'reading the results'
		)) as ResultsPage;
		if (page.status === 'failed') {
			throw new QueryServiceError(page.message ?? 'query failed', 0);
		}
		columns ??= page.columns ?? [];
		const rows = page.data ?? [];
		for (const row of rows) data.push(row);
		if (rows.length < pageSize) break;
	}

	return { columns: columns ?? [], data };
}

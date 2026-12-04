import type { Column } from '../../user-components/interfaces/query-service';
import type { KeboolaCredentials } from './credentials';
import { mapKeboolaResult } from './map-results';
import { runQueryServiceQuery } from './query-service';
import { readKeboolaToken } from './resolve';

export type KeboolaQueryOptions = {
	fetch?: typeof fetch;
	readFile?: (path: string) => Promise<string>;
	/**
	 * The signed-in data app viewer's `X-Kbc-App-User-Token`, when the query runs
	 * for one. Sent together with the Storage token; Keboola row-level security
	 * filters by it. Read per request: it expires within minutes.
	 */
	userToken?: () => string | undefined;
};

/** Run one SQL statement through the Keboola Query Service. */
export async function executeKeboolaQuery(
	sql: string,
	creds: KeboolaCredentials,
	opts: KeboolaQueryOptions = {}
): Promise<{ rows: Record<string, unknown>[]; columns: Column[] }> {
	const result = await runQueryServiceQuery({
		baseUrl: creds.queryServiceUrl,
		branchId: creds.branchId,
		workspaceId: creds.workspaceId,
		sql,
		timeoutMs: creds.timeoutMs,
		...(opts.fetch ? { fetch: opts.fetch } : {}),
		headers: async () => {
			const headers: Record<string, string> = {
				'X-StorageApi-Token': await readKeboolaToken(creds.token, opts.readFile)
			};
			const userToken = opts.userToken?.();
			if (userToken) headers['X-Kbc-App-User-Token'] = userToken;
			return headers;
		}
	});
	return mapKeboolaResult(creds.backend, result);
}

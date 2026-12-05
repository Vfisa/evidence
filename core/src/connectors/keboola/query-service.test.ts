import { describe, expect, it, vi } from 'vitest';
import {
	QueryServiceError,
	RowLevelSecurityError,
	runQueryServiceQuery,
	type QueryServiceRequest
} from './query-service';

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});

type Route = (method: string, path: string, body: unknown) => Response | Promise<Response>;

function fakeFetch(route: Route) {
	return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		const u = new URL(String(url));
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		return route(init?.method ?? 'GET', `${u.pathname}${u.search}`, body);
	});
}

function request(
	fetchMock: ReturnType<typeof fakeFetch>,
	extra: Partial<QueryServiceRequest> = {}
) {
	return {
		baseUrl: 'https://query.keboola.com/',
		branchId: '101',
		workspaceId: '202',
		sql: 'SELECT 1',
		headers: async () => ({ 'X-StorageApi-Token': 'tok' }),
		timeoutMs: 5_000,
		fetch: fetchMock as unknown as typeof fetch,
		pollMinMs: 1,
		pollMaxMs: 2,
		...extra
	} satisfies QueryServiceRequest;
}

const columns = [{ name: 'N', type: 'fixed', nullable: false }];

describe('runQueryServiceQuery', () => {
	it('submits, polls until completed and pages through the results', async () => {
		let polls = 0;
		const fetchMock = fakeFetch((method, path, body) => {
			if (method === 'POST' && path === '/api/v1/branches/101/workspaces/202/queries') {
				expect(body).toEqual({
					statements: ['SELECT 1'],
					transactional: false
				});
				return json({ queryJobId: 'job1' });
			}
			if (path === '/api/v1/queries/job1') {
				const status = ++polls < 3 ? 'processing' : 'completed';
				return json({
					queryJobId: 'job1',
					status,
					statements: [{ id: 's1', status }]
				});
			}
			if (path === '/api/v1/queries/job1/s1/results?offset=0&pageSize=2') {
				return json({ status: 'completed', columns, data: [['1'], ['2']] });
			}
			if (path === '/api/v1/queries/job1/s1/results?offset=2&pageSize=2') {
				return json({ status: 'completed', columns, data: [['3']] });
			}
			return json({ error: `unexpected ${method} ${path}` }, 500);
		});

		const result = await runQueryServiceQuery(request(fetchMock, { pageSize: 2 }));

		expect(result).toEqual({ columns, data: [['1'], ['2'], ['3']] });
		expect(polls).toBe(3);
		const [, init] = fetchMock.mock.calls[0];
		expect(init?.headers).toMatchObject({ 'X-StorageApi-Token': 'tok' });
	});

	it('resolves credential headers before every call', async () => {
		let n = 0;
		const fetchMock = fakeFetch((_m, path) => {
			if (path.endsWith('/queries')) return json({ queryJobId: 'j' });
			if (path === '/api/v1/queries/j') {
				return json({
					queryJobId: 'j',
					status: 'completed',
					statements: [{ id: 's', status: 'completed' }]
				});
			}
			return json({ status: 'completed', columns, data: [] });
		});
		await runQueryServiceQuery(
			request(fetchMock, {
				headers: async () => ({ 'X-StorageApi-Token': `tok-${++n}` })
			})
		);
		const tokens = fetchMock.mock.calls.map(
			([, init]) => (init?.headers as Record<string, string>)['X-StorageApi-Token']
		);
		expect(tokens).toEqual(['tok-1', 'tok-2', 'tok-3']);
	});

	it('surfaces the failed statement error', async () => {
		const fetchMock = fakeFetch((_m, path) => {
			if (path.endsWith('/queries')) return json({ queryJobId: 'j' });
			return json({
				queryJobId: 'j',
				status: 'failed',
				statements: [
					{
						id: 's',
						status: 'failed',
						error: "SQL compilation error: Object 'X' does not exist"
					}
				]
			});
		});
		await expect(runQueryServiceQuery(request(fetchMock))).rejects.toThrow(
			/SQL compilation error: Object 'X' does not exist/
		);
	});

	it('maps a row-level security refusal to RowLevelSecurityError', async () => {
		const fetchMock = fakeFetch(() =>
			json({ exception: 'Row-level security does not allow this query' }, 403)
		);
		const error = await runQueryServiceQuery(request(fetchMock)).catch((e) => e);
		expect(error).toBeInstanceOf(RowLevelSecurityError);
		expect(error.message).toBe('Row-level security does not allow this query');
	});

	it('explains a rejected token', async () => {
		const fetchMock = fakeFetch(() => json({ error: 'Invalid access token' }, 401));
		const error = await runQueryServiceQuery(request(fetchMock)).catch((e) => e);
		expect(error).toBeInstanceOf(QueryServiceError);
		expect(error.status).toBe(401);
		expect(error.message).toMatch(/rejected the Storage API token.*Invalid access token/);
	});

	it('retries a transient poll failure but never resubmits', async () => {
		let polls = 0;
		const fetchMock = fakeFetch((method, path) => {
			if (method === 'POST') return json({ queryJobId: 'j' });
			if (path === '/api/v1/queries/j') {
				if (++polls === 1) return json({}, 503);
				return json({
					queryJobId: 'j',
					status: 'completed',
					statements: [{ id: 's', status: 'completed' }]
				});
			}
			return json({ status: 'completed', columns, data: [['1']] });
		});
		await expect(runQueryServiceQuery(request(fetchMock))).resolves.toMatchObject({
			data: [['1']]
		});
		expect(fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST')).toHaveLength(1);
	});

	it('does not retry a failed submit', async () => {
		const fetchMock = fakeFetch(() => json({ error: 'busy' }, 503));
		await expect(runQueryServiceQuery(request(fetchMock))).rejects.toThrow(/HTTP 503: busy/);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('cancels the job when the timeout is reached', async () => {
		const fetchMock = fakeFetch((method, path) => {
			if (method === 'POST' && path.endsWith('/queries')) return json({ queryJobId: 'j' });
			if (method === 'POST' && path === '/api/v1/queries/j/cancel')
				return json({ queryJobId: 'j' });
			return json({ queryJobId: 'j', status: 'processing', statements: [] });
		});
		await expect(
			runQueryServiceQuery(request(fetchMock, { timeoutMs: 20, pollMinMs: 5, pollMaxMs: 5 }))
		).rejects.toThrow(/timed out after 0s and was cancelled/);
		expect(
			fetchMock.mock.calls.some(([u, i]) => String(u).endsWith('/cancel') && i?.method === 'POST')
		).toBe(true);
	});
});

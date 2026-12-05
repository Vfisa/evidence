/**
 * Query execution through the Keboola Query Service (connection.yaml `type: keboola`).
 *
 * Stateless: every query submits a Query Service job with a freshly read
 * Storage token, so a data app's rotating token file is always honoured.
 */

import { executeKeboolaQuery as runKeboolaQuery } from '@evidence/core/connectors/keboola/run-query';
import type { KeboolaCredentials } from '@evidence/core/connectors/keboola/credentials';
import type { QueryResult } from './types';

export async function executeKeboolaQuery(
	sql: string,
	config: KeboolaCredentials
): Promise<QueryResult> {
	return runKeboolaQuery(sql, config);
}

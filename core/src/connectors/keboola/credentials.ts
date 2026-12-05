import type { KeboolaBackend } from './connection-schema';

/**
 * Execution-layer settings for the Keboola Query Service connector, resolved
 * from connection.yaml plus the variables a Keboola data app injects.
 */
export type KeboolaCredentials = {
	backend: KeboolaBackend;
	/** Query Service base URL, without a trailing slash. */
	queryServiceUrl: string;
	/** Storage API stack URL, without a trailing slash, when known. */
	kbcUrl?: string;
	/**
	 * A fixed Storage API token, or a path to a file holding it. Data apps mount a
	 * rotating token file, so the path is read again before every query.
	 */
	token: { value: string } | { path: string };
	branchId: string;
	workspaceId: string;
	/** Bucket IDs whose tables are cataloged (validation, `evidence tables`). */
	buckets: string[];
	timeoutMs: number;
};

/**
 * BigQuery dataset name of a Keboola bucket: datasets cannot contain `.` or `-`,
 * so Keboola replaces both with `_` (`in.c-main` → `in_c_main`). Only the
 * bucket is renamed; table names keep their original form.
 */
export function bucketToBigQueryDataset(bucketId: string): string {
	return bucketId.replace(/[.-]/g, '_');
}

/**
 * Schemas the metadata loader introspects: Snowflake schemas are the bucket IDs
 * themselves, BigQuery datasets are the renamed bucket IDs.
 */
export function keboolaSchemaAllowlist(backend: KeboolaBackend, buckets: string[]): string[] {
	return backend === 'bigquery' ? buckets.map(bucketToBigQueryDataset) : [...buckets];
}

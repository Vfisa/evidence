import { z } from 'zod/v4';
import type { ConnectionFieldMeta } from '../connection-schema';
import { notTemplatePlaceholder, PLACEHOLDER_MESSAGE } from '../connection-placeholder';

const meta = (m: ConnectionFieldMeta): ConnectionFieldMeta => m;

export const KEBOOLA_BACKENDS = ['auto', 'snowflake', 'bigquery'] as const;
export type KeboolaBackendSetting = (typeof KEBOOLA_BACKENDS)[number];
export type KeboolaBackend = Exclude<KeboolaBackendSetting, 'auto'>;

const optionalString = () =>
	z
		.string()
		.transform((s) => s.trim())
		.refine(notTemplatePlaceholder, PLACEHOLDER_MESSAGE)
		.optional();

// IDs arrive as numbers when written unquoted in YAML; normalize to digit strings.
const numericId = () =>
	z
		.union([z.string(), z.number()])
		.transform((v) => String(v).trim())
		.refine((s) => /^\d+$/.test(s), { message: 'must be a numeric ID.' })
		.optional();

/**
 * Keboola Query Service connection. Built for Keboola data apps: every field is
 * optional and falls back to the variable the platform injects when the app has
 * Storage access, so inside a data app `type: keboola` is a complete config.
 */
export const keboolaBase = z.object({
	type: z.literal('keboola'),

	backend: z
		.enum(KEBOOLA_BACKENDS)
		.default('auto')
		.meta(
			meta({
				label: 'Backend',
				description:
					'Storage backend of the Keboola project, which sets the SQL dialect. `auto` asks the Storage API.',
				category: 'context'
			})
		),

	kbc_url: optionalString().meta(
		meta({
			label: 'Keboola URL',
			description:
				'Stack URL, e.g. https://connection.eu-central-1.keboola.com. Default: `KBC_URL`.',
			category: 'context'
		})
	),

	query_service_url: optionalString().meta(
		meta({
			label: 'Query Service URL',
			description:
				'Default: `QUERY_SERVICE_URL`, else discovered from the Storage API index at `kbc_url`.',
			category: 'context'
		})
	),

	token: optionalString().meta(
		meta({
			label: 'Storage API token',
			description:
				'Default: the file named by `STORAGE_API_TOKEN_PATH` (re-read per query), else `KBC_TOKEN`.',
			category: 'credential',
			secret: true
		})
	),

	branch_id: numericId().meta(
		meta({
			label: 'Branch ID',
			description: 'Numeric branch ID. Default: `BRANCH_ID`.',
			category: 'context'
		})
	),

	workspace_id: numericId().meta(
		meta({
			label: 'Workspace ID',
			description:
				'Numeric workspace ID. Default: the manifest at `KBC_WORKSPACE_MANIFEST_PATH`, else `WORKSPACE_ID`.',
			category: 'context'
		})
	),

	buckets: z
		.array(z.string().min(1))
		.default([])
		.meta(
			meta({
				label: 'Buckets',
				description:
					'Bucket IDs (e.g. `in.c-main`) whose tables Evidence catalogs for validation and `evidence tables`. Required on BigQuery.',
				category: 'visibility'
			})
		),

	timeout_seconds: z
		.number()
		.int()
		.positive()
		.default(300)
		.meta(
			meta({
				label: 'Timeout (seconds)',
				description: 'How long to wait for a query before cancelling it. Default: `300`.',
				category: 'context'
			})
		)
});

export const keboolaConnectionSchema = keboolaBase;

export type KeboolaConnection = z.infer<typeof keboolaConnectionSchema>;

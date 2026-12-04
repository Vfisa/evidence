import type { Column } from '../../user-components/interfaces/query-service';
import { getSnowflakeToJsType, type JsType } from '../snowflake/type-mapping';
import { getBigQueryToJsType } from '../bigquery/type-mapping';
import { normalizeDateRows } from '../snowflake/normalize-date-rows';
import { normalizeSparklineRows } from '../normalize-sparkline-rows';
import type { KeboolaBackend } from './connection-schema';
import type { QueryServiceColumn, QueryServiceResult } from './query-service';

/**
 * Query Service sends every cell as a string. Cells are parsed by column type
 * into what the native Snowflake / BigQuery connectors return, so components
 * see the same values whichever connector is used:
 *
 * - Snowflake reports internal type names (`fixed`, `real`, `text`, `date`,
 *   `timestamp_ntz`, …) and encodes dates as epoch days and timestamps as epoch
 *   seconds (`timestamp_tz` adds its offset in minutes + 1440).
 * - BigQuery reports legacy SQL names (`INTEGER`, `FLOAT`, `NUMERIC`, `BOOLEAN`,
 *   `DATE`, `DATETIME`, `TIMESTAMP`) and text values, with TIMESTAMP as
 *   `YYYY-MM-DD HH:MM:SS[.ffffff] +0000 UTC`.
 */

const EPOCH = /^-?\d+(\.\d+)?$/;
const EPOCH_WITH_OFFSET = /^(-?\d+(?:\.\d+)?) (\d+)$/;
const BIGQUERY_UTC_SUFFIX = / \+0000 UTC$/;
const TIME_ONLY = /^\d{2}:\d{2}:\d{2}/;
const DAY_MS = 86_400_000;

export function jsTypeFor(backend: KeboolaBackend, type: string): JsType {
	return backend === 'bigquery' ? getBigQueryToJsType(type) : getSnowflakeToJsType(type);
}

export function mapKeboolaColumns(
	backend: KeboolaBackend,
	columns: QueryServiceColumn[]
): Column[] {
	return columns.map((c) => ({
		name: c.name,
		clickhouseType: c.type,
		jsType: jsTypeFor(backend, c.type),
		nullable: c.nullable ?? true
	}));
}

function parseNumber(cell: string): number | string {
	if (cell === '') return cell;
	const n = Number(cell);
	return Number.isFinite(n) ? n : cell;
}

function parseBoolean(cell: string): boolean | string {
	const v = cell.toLowerCase();
	if (v === 'true' || v === '1') return true;
	if (v === 'false' || v === '0') return false;
	return cell;
}

/** A Date whose UTC fields are the stored wall-clock time, or the cell when unparseable. */
function parseDateLike(type: string, cell: string): Date | string {
	const t = type.toLowerCase();
	if (t === 'time' || (TIME_ONLY.test(cell) && !cell.includes('-'))) return cell;

	if (EPOCH.test(cell)) {
		// Snowflake DATE is epoch days; every timestamp type is epoch seconds.
		const ms = t === 'date' ? Number(cell) * DAY_MS : parseFloat(cell) * 1000;
		const d = new Date(ms);
		return Number.isNaN(d.getTime()) ? cell : d;
	}

	const withOffset = cell.match(EPOCH_WITH_OFFSET);
	if (withOffset) {
		// Snowflake TIMESTAMP_TZ: epoch seconds + (offset minutes + 1440). Shift to
		// the stored offset, as the Snowflake connector does.
		const offsetMinutes = Number(withOffset[2]) - 1440;
		const d = new Date(parseFloat(withOffset[1]) * 1000 + offsetMinutes * 60_000);
		return Number.isNaN(d.getTime()) ? cell : d;
	}

	let candidate = cell.replace(BIGQUERY_UTC_SUFFIX, 'Z');
	// No zone (DATE, DATETIME, TIMESTAMP_NTZ text): read it as UTC wall time, never local.
	const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(candidate);
	if (!hasZone) {
		candidate = candidate.includes(' ') ? candidate.replace(' ', 'T') : candidate;
		candidate = /^\d{4}-\d{2}-\d{2}$/.test(candidate) ? `${candidate}T00:00:00Z` : `${candidate}Z`;
	} else if (candidate.includes(' ') && !candidate.includes('T')) {
		candidate = candidate.replace(' ', 'T');
	}
	const d = new Date(candidate);
	return Number.isNaN(d.getTime()) ? cell : d;
}

function parseObject(cell: string): unknown {
	try {
		return JSON.parse(cell);
	} catch {
		return cell;
	}
}

function parserFor(jsType: JsType, type: string): (cell: string) => unknown {
	switch (jsType) {
		case 'number':
			return parseNumber;
		case 'boolean':
			return parseBoolean;
		case 'date':
			return (cell) => parseDateLike(type, cell);
		case 'object':
			return parseObject;
		default:
			return (cell) => cell;
	}
}

/** Query Service result → Evidence rows and columns. */
export function mapKeboolaResult(
	backend: KeboolaBackend,
	result: QueryServiceResult
): { rows: Record<string, unknown>[]; columns: Column[] } {
	const columns = mapKeboolaColumns(backend, result.columns);
	const parsers = columns.map((c, i) => parserFor(c.jsType, result.columns[i].type));

	const rows = result.data.map((cells) => {
		const row: Record<string, unknown> = {};
		for (let i = 0; i < columns.length; i++) {
			const cell = cells[i];
			row[columns[i].name] = cell === null || cell === undefined ? null : parsers[i](cell);
		}
		return row;
	});

	const dateColumns = new Set(columns.filter((c) => c.jsType === 'date').map((c) => c.name));
	normalizeDateRows(rows, dateColumns);
	normalizeSparklineRows(rows, columns);
	return { rows, columns };
}

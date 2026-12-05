import { describe, expect, it } from 'vitest';
import { mapKeboolaResult } from './map-results';
import { bucketToBigQueryDataset, keboolaSchemaAllowlist } from './credentials';

describe('mapKeboolaResult — Snowflake backend', () => {
	const columns = [
		{ name: 'ID', type: 'fixed', nullable: false },
		{ name: 'RATIO', type: 'real' },
		{ name: 'NAME', type: 'text' },
		{ name: 'ACTIVE', type: 'boolean' },
		{ name: 'DAY', type: 'date' },
		{ name: 'AT_NTZ', type: 'timestamp_ntz' },
		{ name: 'AT_TZ', type: 'timestamp_tz' },
		{ name: 'PAYLOAD', type: 'variant' },
		{ name: '__ev_sparkline_amount', type: 'array' }
	];

	it('parses string cells into the values the Snowflake connector returns', () => {
		const { rows, columns: mapped } = mapKeboolaResult('snowflake', {
			columns,
			data: [
				[
					'42',
					'0.5',
					'Acme',
					'true',
					'19723', // epoch days → 2024-01-01
					'1704112200.000000000', // 2024-01-01 12:30:00
					'1704112200.000000000 1500', // + 60 min stored offset
					'{"a":1}',
					'[["2024-01-01",3],["2024-01-02",4]]'
				],
				[null, null, null, 'false', null, null, null, null, null]
			]
		});

		expect(rows[0]).toEqual({
			ID: 42,
			RATIO: 0.5,
			NAME: 'Acme',
			ACTIVE: true,
			DAY: '2024-01-01',
			AT_NTZ: '2024-01-01 12:30:00',
			AT_TZ: '2024-01-01 13:30:00',
			PAYLOAD: { a: 1 },
			__ev_sparkline_amount: [
				['2024-01-01', 3],
				['2024-01-02', 4]
			]
		});
		expect(rows[1]).toMatchObject({ ID: null, ACTIVE: false, DAY: null });
		expect(mapped.map((c) => [c.name, c.jsType])).toEqual([
			['ID', 'number'],
			['RATIO', 'number'],
			['NAME', 'string'],
			['ACTIVE', 'boolean'],
			['DAY', 'date'],
			['AT_NTZ', 'date'],
			['AT_TZ', 'date'],
			['PAYLOAD', 'object'],
			['__ev_sparkline_amount', 'object']
		]);
		expect(mapped[0]).toEqual({
			name: 'ID',
			clickhouseType: 'fixed',
			jsType: 'number',
			nullable: false
		});
	});

	it('keeps text-typed numbers as strings (untyped Keboola tables)', () => {
		const { rows } = mapKeboolaResult('snowflake', {
			columns: [{ name: 'AMOUNT', type: 'text' }],
			data: [['10']]
		});
		expect(rows[0].AMOUNT).toBe('10');
	});
});

describe('mapKeboolaResult — BigQuery backend', () => {
	it('parses BigQuery type names and value formats', () => {
		const { rows, columns } = mapKeboolaResult('bigquery', {
			columns: [
				{ name: 'id', type: 'INTEGER' },
				{ name: 'price', type: 'NUMERIC' },
				{ name: 'share', type: 'FLOAT' },
				{ name: 'ok', type: 'BOOLEAN' },
				{ name: 'day', type: 'DATE' },
				{ name: 'local', type: 'DATETIME' },
				{ name: 'at', type: 'TIMESTAMP' },
				{ name: 'clock', type: 'TIME' },
				{ name: 'name', type: 'STRING' },
				{ name: '__ev_sparkline_amount', type: 'STRING' }
			],
			data: [
				[
					'7',
					'99.95',
					'0.25',
					'false',
					'2024-01-01',
					'2024-01-01T12:30:00',
					'2024-01-01 12:30:00.123456 +0000 UTC',
					'12:30:00',
					'Acme',
					'[["2024-01-01",3]]'
				]
			]
		});

		expect(rows[0]).toEqual({
			id: 7,
			price: 99.95,
			share: 0.25,
			ok: false,
			day: '2024-01-01',
			local: '2024-01-01 12:30:00',
			at: '2024-01-01 12:30:00',
			clock: '12:30:00',
			name: 'Acme',
			__ev_sparkline_amount: [['2024-01-01', 3]]
		});
		expect(columns.find((c) => c.name === 'day')?.jsType).toBe('date');
	});

	it('accepts epoch-encoded timestamps too', () => {
		const { rows } = mapKeboolaResult('bigquery', {
			columns: [{ name: 'at', type: 'TIMESTAMP' }],
			data: [['1704112200.0']]
		});
		expect(rows[0].at).toBe('2024-01-01 12:30:00');
	});
});

describe('bucket names', () => {
	it('renames buckets to BigQuery datasets', () => {
		expect(bucketToBigQueryDataset('in.c-main')).toBe('in_c_main');
		expect(bucketToBigQueryDataset('out.c-Test-Data---Orders')).toBe('out_c_Test_Data___Orders');
	});

	it('scopes the metadata allowlist per backend', () => {
		expect(keboolaSchemaAllowlist('snowflake', ['in.c-main'])).toEqual(['in.c-main']);
		expect(keboolaSchemaAllowlist('bigquery', ['in.c-main'])).toEqual(['in_c_main']);
	});
});

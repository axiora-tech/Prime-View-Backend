import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import { SalesService } from '../src/sales/sales.service';
import { Prisma } from '@prisma/client';

describe('PERF-08: Sales History Backend SQL Consolidation Suite', () => {
  const superAdminSession = {
    role: 'super_admin',
    adminId: 'admin-super-1',
    username: 'superadmin',
    fullName: 'Super Administrator',
  };

  const subAdminSession = {
    role: 'sub_admin',
    adminId: 'admin-sub-1',
    username: 'salesofficer',
    fullName: 'Sales Officer',
    assignedBlocks: ['royal', 'abbott'],
    permissions: {
      can_view_sales_reports: true,
      can_view_sales_history: true,
    },
  };

  function createMockPrisma(opts: {
    queryRawResult?: any[];
    adminUsers?: any[];
    findFirstAdmin?: any;
  } = {}) {
    let queryRawCalls = 0;
    let lastQueryRawSql: any = null;
    let findManyAdminCalls = 0;
    let findFirstAdminCalls = 0;
    let lastFindManyArgs: any = null;

    const mockTx = {
      $queryRaw: async (querySql: any, ...args: any[]) => {
        queryRawCalls++;
        // If called as tagged template literal with interpolated consolidatedSql, args[0] is consolidatedSql
        lastQueryRawSql = args.length > 0 && args[0]?.strings ? args[0] : querySql;
        return opts.queryRawResult !== undefined
          ? opts.queryRawResult
          : [
              {
                kpis: {
                  totalPlotsSold: 2,
                  totalRevenuePkr: 15000000,
                  todayPlotsSold: 1,
                  todayRevenuePkr: 7500000,
                },
                top_closer: {
                  createdByAdminId: 'admin-sub-1',
                  cnt: 2,
                  rev: 15000000,
                },
                categories: [
                  { category: 'residential', cnt: 2, rev: 15000000 },
                ],
                rows: [
                  {
                    id: 'b-1',
                    bookingDate: '2026-11-04T10:00:00.000Z',
                    plotId: 'p-1',
                    paymentType: 'installment',
                    installmentPlan: { totalPayment: 7500000 },
                    createdByAdminId: 'admin-sub-1',
                    plotNumber: 'R-101',
                    blockId: 'royal',
                    blockName: 'Royal Block',
                    category: 'residential',
                    size: '1 Kanal',
                    price: 7000000,
                    cid: 'c-1',
                    customerName: 'Ahmad Khan',
                    membershipNo: 'PV-1001',
                    registrationStatus: 'complete',
                    sale_price: 7500000,
                  },
                ],
              },
            ];
      },
      adminUser: {
        findMany: async (args: any) => {
          findManyAdminCalls++;
          lastFindManyArgs = args;
          return (
            opts.adminUsers || [
              {
                id: 'admin-sub-1',
                username: 'salesofficer',
                fullName: 'Sales Officer',
                role: 'sub_admin',
              },
            ]
          );
        },
        findFirst: async (args: any) => {
          findFirstAdminCalls++;
          return opts.findFirstAdmin || null;
        },
      },
    };

    const mockPrisma = {
      withScopedSession: async (_session: any, callback: (tx: any) => Promise<any>) => {
        return callback(mockTx);
      },
      getQueryRawCalls: () => queryRawCalls,
      getLastQueryRawSql: () => lastQueryRawSql,
      getFindManyAdminCalls: () => findManyAdminCalls,
      getFindFirstAdminCalls: () => findFirstAdminCalls,
      getLastFindManyArgs: () => lastFindManyArgs,
    };

    return mockPrisma;
  }

  test('1. Executes exactly ONE $queryRaw database call instead of 4 independent queries', async () => {
    const mockPrisma = createMockPrisma();
    const service = new SalesService(mockPrisma as any);

    const res = await service.getSalesHistory(superAdminSession, { page: 1, pageSize: 10 });

    assert.equal(res.ok, true);
    assert.equal(mockPrisma.getQueryRawCalls(), 1, 'Expected exactly 1 $queryRaw call');
  });

  function extractSqlAndValues(sqlObj: any): { sql: string; values: any[] } {
    let text = '';
    const vals: any[] = [];
    if (!sqlObj) return { sql: '', values: [] };
    if (typeof sqlObj === 'string') return { sql: sqlObj, values: [] };
    if (sqlObj.strings) {
      const strings = sqlObj.strings;
      const values = sqlObj.values || [];
      for (let i = 0; i < strings.length; i++) {
        text += strings[i];
        if (i < values.length) {
          const v = values[i];
          if (v && typeof v === 'object' && v.strings) {
            const nested = extractSqlAndValues(v);
            text += nested.sql;
            vals.push(...nested.values);
          } else if (Array.isArray(v)) {
            for (const item of v) {
              if (item && typeof item === 'object' && item.strings) {
                const nested = extractSqlAndValues(item);
                text += nested.sql;
                vals.push(...nested.values);
              } else {
                vals.push(item);
              }
            }
          } else {
            text += ` $${vals.length + 1} `;
            vals.push(v);
          }
        }
      }
    } else if (sqlObj.sql) {
      text = sqlObj.sql;
      vals.push(...(sqlObj.values || []));
    }
    return { sql: text, values: vals };
  }

  test('2. Consolidated SQL contains all sub-CTEs and JSON aggregations', async () => {
    const mockPrisma = createMockPrisma();
    const service = new SalesService(mockPrisma as any);

    await service.getSalesHistory(superAdminSession, { page: 1, pageSize: 10 });
    const rawSql = mockPrisma.getLastQueryRawSql();
    const { sql: fullSql } = extractSqlAndValues(rawSql);

    assert.ok(fullSql.includes('WITH ranked_bookings AS'), 'Missing ranked_bookings CTE');
    assert.ok(fullSql.includes('latest_sales AS'), 'Missing latest_sales CTE');
    assert.ok(fullSql.includes('kpi_summary AS'), 'Missing kpi_summary CTE');
    assert.ok(fullSql.includes('top_closer AS'), 'Missing top_closer CTE');
    assert.ok(fullSql.includes('category_summary AS'), 'Missing category_summary CTE');
    assert.ok(fullSql.includes('paged_rows AS'), 'Missing paged_rows CTE');
    assert.ok(fullSql.includes('row_to_json(k)'), 'Missing row_to_json for KPIs');
    assert.ok(fullSql.includes('row_to_json(tc)'), 'Missing row_to_json for top closer');
    assert.ok(fullSql.includes('json_agg(cs)'), 'Missing json_agg for categories');
    assert.ok(fullSql.includes('json_agg(pr)'), 'Missing json_agg for paged rows');
  });

  test('3. Query is strictly parameterized with Prisma.sql and join', async () => {
    const mockPrisma = createMockPrisma();
    const service = new SalesService(mockPrisma as any);

    await service.getSalesHistory(superAdminSession, {
      page: 2,
      pageSize: 25,
      blockId: 'royal',
      category: 'residential',
    });

    const rawSql = mockPrisma.getLastQueryRawSql();
    const { values } = extractSqlAndValues(rawSql);
    assert.ok(Array.isArray(values), 'SQL query must have parameterized values');
    // Values must include pageSize (25) and offset (25)
    assert.ok(values.includes(25), 'PageSize or offset must be parameterized');
    assert.ok(values.includes('royal'), 'Block ID must be parameterized');
    assert.ok(values.includes('residential'), 'Category must be parameterized');
  });

  test('4. Short-circuits with emptyResult() when totalPlotsSold is 0', async () => {
    const mockPrisma = createMockPrisma({
      queryRawResult: [
        {
          kpis: {
            totalPlotsSold: 0,
            totalRevenuePkr: 0,
            todayPlotsSold: 0,
            todayRevenuePkr: 0,
          },
          top_closer: null,
          categories: [],
          rows: [],
        },
      ],
    });
    const service = new SalesService(mockPrisma as any);

    const res = await service.getSalesHistory(superAdminSession, { page: 1, pageSize: 10 });

    assert.equal(res.ok, true);
    if ('total' in res) {
      assert.equal(res.total, 0);
    } else {
      assert.fail('Expected total property on successful response');
    }
    assert.equal(res.items.length, 0);
    assert.equal(res.kpis.totalPlotsSold, 0);
    assert.equal(res.kpis.topCloser, null);
    assert.equal(mockPrisma.getFindManyAdminCalls(), 0, 'No admin lookup should run for empty result');
  });

  test('5. Parses KPIs and top closer from consolidated query result correctly', async () => {
    const mockPrisma = createMockPrisma({
      queryRawResult: [
        {
          kpis: {
            totalPlotsSold: '5',
            totalRevenuePkr: '25000000',
            todayPlotsSold: '2',
            todayRevenuePkr: '10000000',
          },
          top_closer: {
            createdByAdminId: 'admin-sub-1',
            cnt: '3',
            rev: '15000000',
          },
          categories: [
            { category: 'commercial', cnt: '2', rev: '10000000' },
            { category: 'residential', cnt: '3', rev: '15000000' },
          ],
          rows: [],
        },
      ],
    });
    const service = new SalesService(mockPrisma as any);

    const res = await service.getSalesHistory(superAdminSession, { page: 1, pageSize: 10 });

    assert.equal(res.kpis.totalPlotsSold, 5);
    assert.equal(res.kpis.totalRevenuePkr, 25000000);
    assert.equal(res.kpis.todayPlotsSold, 2);
    assert.equal(res.kpis.todayRevenuePkr, 10000000);
    assert.equal(res.kpis.topCloser?.count, 3);
    assert.equal(res.kpis.topCloser?.revenuePkr, 15000000);
    assert.equal(res.kpis.salesByCategory['commercial'].count, 2);
    assert.equal(res.kpis.salesByCategory['residential'].revenuePkr, 15000000);
  });

  test('6. Formats items with registration status, dates, and resolved admin names', async () => {
    const mockPrisma = createMockPrisma();
    const service = new SalesService(mockPrisma as any);

    const res = await service.getSalesHistory(superAdminSession, { page: 1, pageSize: 10 });

    assert.equal(res.items.length, 1);
    const item = res.items[0];
    assert.equal(item.plotNumber, 'R-101');
    assert.equal(item.blockName, 'Royal Block');
    assert.equal(item.price, 7500000);
    assert.equal(item.customerName, 'Ahmad Khan');
    assert.equal(item.registrationStatusLabel, 'Portal issued');
    assert.equal(item.sellerAdminName, 'Sales Officer');
    assert.equal(item.sellerAdminRole, 'sub_admin');
  });

  test('7. Enforces sub-admin permission check: throws ForbiddenException if lacking permissions', async () => {
    const unauthorizedSession = {
      role: 'sub_admin',
      adminId: 'admin-sub-no-perm',
      permissions: {
        can_view_sales_reports: false,
        can_view_sales_history: false,
      },
    };
    const mockPrisma = createMockPrisma();
    const service = new SalesService(mockPrisma as any);

    await assert.rejects(
      async () => {
        await service.getSalesHistory(unauthorizedSession, {});
      },
      (err: any) => err instanceof ForbiddenException
    );
  });

  test('8. Sub-admin block scoping injects assigned block constraints', async () => {
    const mockPrisma = createMockPrisma();
    const service = new SalesService(mockPrisma as any);

    await service.getSalesHistory(subAdminSession, {});
    const rawSql = mockPrisma.getLastQueryRawSql();
    const { values } = extractSqlAndValues(rawSql);

    assert.ok(values.includes('royal'), 'Assigned block royal must be in query values');
    assert.ok(values.includes('abbott'), 'Assigned block abbott must be in query values');
  });
});

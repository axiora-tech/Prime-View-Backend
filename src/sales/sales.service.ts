import { Injectable, ForbiddenException, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, PlotCategory } from '@prisma/client';

export interface SalesHistoryFilters {
  datePreset?: 'today' | 'yesterday' | 'last_7_days' | 'last_30_days' | 'this_month' | 'all';
  dateFrom?: string; // YYYY-MM-DD
  dateTo?: string; // YYYY-MM-DD
  adminId?: string;
  blockId?: string;
  category?: 'all' | PlotCategory;
  paymentType?: 'all' | 'one_time' | 'installment';
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface SalesHistoryItem {
  id: string;
  auditId: string;
  timestamp: string;
  dateStr: string;
  timeStr: string;
  plotId: string;
  plotNumber: string;
  blockId: string;
  blockName: string;
  category: PlotCategory;
  size: string;
  price: number;
  customerId: string;
  customerName: string;
  membershipNo: string;
  paymentType: 'one_time' | 'installment';
  sellerAdminId: string;
  sellerAdminName: string;
  sellerAdminRole: 'super_admin' | 'sub_admin';
  registrationStatusLabel: 'Needs registration' | 'Portal issued';
}

function getPktDateBoundaries(now = new Date()) {
  // Asia/Karachi is UTC+5 (no daylight saving)
  const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
  const pktNow = new Date(now.getTime() + PKT_OFFSET_MS);

  const y = pktNow.getUTCFullYear();
  const m = pktNow.getUTCMonth();
  const d = pktNow.getUTCDate();

  const startOfToday = new Date(Date.UTC(y, m, d) - PKT_OFFSET_MS);
  const startOfTomorrow = new Date(Date.UTC(y, m, d + 1) - PKT_OFFSET_MS);
  const startOfYesterday = new Date(Date.UTC(y, m, d - 1) - PKT_OFFSET_MS);
  const last7 = new Date(Date.UTC(y, m, d - 7) - PKT_OFFSET_MS);
  const last30 = new Date(Date.UTC(y, m, d - 30) - PKT_OFFSET_MS);
  const thisMonth = new Date(Date.UTC(y, m, 1) - PKT_OFFSET_MS);

  return {
    startOfToday,
    startOfTomorrow,
    startOfYesterday,
    last7,
    last30,
    thisMonth,
  };
}

function parsePktDateBoundary(dateStr: string, isEnd = false): Date {
  const parts = dateStr.trim().split('-');
  const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
  if (parts.length === 3) {
    const year = parseInt(parts[0], 10);
    const month = parseInt(parts[1], 10) - 1;
    const day = parseInt(parts[2], 10) + (isEnd ? 1 : 0);
    return new Date(Date.UTC(year, month, day) - PKT_OFFSET_MS);
  }
  const d = new Date(dateStr);
  if (isEnd) d.setDate(d.getDate() + 1);
  return d;
}

@Injectable()
export class SalesService {
  private readonly logger = new Logger(SalesService.name);

  constructor(private prisma: PrismaService) {}

  async getSalesHistory(session: any, filters: SalesHistoryFilters) {
    try {
      // 1. Authorization + Scoping
      let assignedBlocks: string[] | null = null;

      if (session.role === 'super_admin') {
        assignedBlocks = null;
      } else {
        const hasSalesBox = Boolean(
          session.permissions?.can_view_sales_reports &&
          session.permissions?.can_view_sales_history
        );
        if (!hasSalesBox) {
          throw new ForbiddenException({
            error: 'FORBIDDEN_SALES_HISTORY_ACCESS',
            message: 'You do not have permission to view sales history.',
          });
        }
        assignedBlocks = session.assignedBlocks || [];
      }

      if (assignedBlocks !== null && filters.blockId && filters.blockId !== 'all') {
        if (!assignedBlocks.includes(filters.blockId)) {
          return this.emptyResult();
        }
      }

      return await this.prisma.withScopedSession(session, async (tx) => {
        // ── Pagination params ──
        const page = Math.max(1, Number(filters.page) || 1);
        const pageSize = Math.min(Math.max(1, Number(filters.pageSize) || 10), 10000);
        const offset = (page - 1) * pageSize;

        // ── Date boundaries (for "today" KPI and date filters) using PKT (UTC+5) ──
        const now = new Date();
        const pktBoundaries = getPktDateBoundaries(now);

        // ── Build WHERE conditions ──
        const conditions: Prisma.Sql[] = [];
        conditions.push(Prisma.sql`b."status" IN ('active', 'completed', 'confirmed')`);
        conditions.push(Prisma.sql`p."status" IN ('booked', 'allotted', 'disputed')`);

        // Sub-admin block scoping
        if (assignedBlocks !== null) {
          if (assignedBlocks.length === 0) {
            return this.emptyResult();
          }
          conditions.push(Prisma.sql`p."blockId" IN (${Prisma.join(assignedBlocks)})`);
        }

        // Block filter
        if (filters.blockId && filters.blockId !== 'all') {
          conditions.push(Prisma.sql`p."blockId" = ${filters.blockId}`);
        }

        // Category filter
        if (filters.category && filters.category !== 'all') {
          conditions.push(Prisma.sql`p."category"::text = ${filters.category}`);
        }

        // Payment type filter
        if (filters.paymentType && filters.paymentType !== 'all') {
          conditions.push(Prisma.sql`b."paymentType"::text = ${filters.paymentType}`);
        }

        // Admin filter — resolve the admin before building SQL
        if (filters.adminId && filters.adminId !== 'all') {
          const isSuperAdminFilter =
            filters.adminId.toLowerCase() === 'superadmin' ||
            filters.adminId.toLowerCase() === 'super_admin' ||
            filters.adminId.toLowerCase() === 'admin' ||
            filters.adminId === 'admin-1';

          if (isSuperAdminFilter) {
            const superAdmins = await tx.adminUser.findMany({
              where: {
                OR: [
                  { role: 'super_admin' },
                  { username: { in: ['admin', 'superadmin', 'super_admin'] } },
                  { id: { in: ['admin-1', 'superadmin', 'super_admin'] } },
                ],
              },
              select: { id: true, username: true },
            });
            const superAdminIds = new Set<string>([
              filters.adminId,
              'admin-1',
              'admin',
              'superadmin',
              'super_admin',
              ...superAdmins.map((a) => a.id),
              ...superAdmins.map((a) => a.username),
            ]);
            conditions.push(Prisma.sql`b."createdByAdminId" IN (${Prisma.join(Array.from(superAdminIds))})`);
          } else {
            const targetAdmin = await tx.adminUser.findFirst({
              where: { OR: [{ id: filters.adminId }, { username: filters.adminId }] },
              select: { id: true, username: true },
            });
            if (targetAdmin) {
              const adminIdentifiers = Array.from(new Set([
                filters.adminId,
                targetAdmin.id,
                targetAdmin.username,
              ]));
              conditions.push(Prisma.sql`b."createdByAdminId" IN (${Prisma.join(adminIdentifiers)})`);
            } else {
              // Admin not found — no results can match
              conditions.push(Prisma.sql`b."createdByAdminId" = ${filters.adminId}`);
            }
          }
        }

        // Search filter (expanded to plot, customer, CNIC, block name, booking ID, paper reference)
        if (filters.search && filters.search.trim()) {
          const s = `%${filters.search.trim()}%`;
          conditions.push(Prisma.sql`(
            p."plotNumber" ILIKE ${s}
            OR c."fullName" ILIKE ${s}
            OR c."membershipNo" ILIKE ${s}
            OR c."cnic" ILIKE ${s}
            OR bl."name" ILIKE ${s}
            OR b."id" ILIKE ${s}
            OR b."paperInstallmentRef" ILIKE ${s}
          )`);
        }

        // Date preset filter (using PKT boundaries)
        if (filters.datePreset && filters.datePreset !== 'all') {
          if (filters.datePreset === 'today') {
            conditions.push(Prisma.sql`b."bookingDate" >= ${pktBoundaries.startOfToday} AND b."bookingDate" < ${pktBoundaries.startOfTomorrow}`);
          } else if (filters.datePreset === 'yesterday') {
            conditions.push(Prisma.sql`b."bookingDate" >= ${pktBoundaries.startOfYesterday} AND b."bookingDate" < ${pktBoundaries.startOfToday}`);
          } else if (filters.datePreset === 'last_7_days') {
            conditions.push(Prisma.sql`b."bookingDate" >= ${pktBoundaries.last7}`);
          } else if (filters.datePreset === 'last_30_days') {
            conditions.push(Prisma.sql`b."bookingDate" >= ${pktBoundaries.last30}`);
          } else if (filters.datePreset === 'this_month') {
            conditions.push(Prisma.sql`b."bookingDate" >= ${pktBoundaries.thisMonth}`);
          }
        } else if (filters.dateFrom || filters.dateTo) {
          if (filters.dateFrom) {
            conditions.push(Prisma.sql`b."bookingDate" >= ${parsePktDateBoundary(filters.dateFrom, false)}`);
          }
          if (filters.dateTo) {
            conditions.push(Prisma.sql`b."bookingDate" < ${parsePktDateBoundary(filters.dateTo, true)}`);
          }
        }

        const whereClause = Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;

        // ── Consolidated CTE & Aggregation: single roundtrip for KPIs, top closer, categories, and rows ──
        const consolidatedSql = Prisma.sql`
          WITH all_sales AS (
            SELECT
              b."id",
              b."bookingDate",
              b."plotId",
              b."paymentType",
              b."installmentPlan",
              b."createdByAdminId",
              b."customerId",
              p."plotNumber",
              p."blockId",
              p."category",
              p."size",
              p."price",
              bl."name" AS "blockName",
              c."id" AS "cid",
              c."fullName" AS "customerName",
              c."membershipNo",
              c."registrationStatus",
              COALESCE(
                NULLIF((b."installmentPlan"->>'totalPayment')::numeric, 0),
                p."price"
              ) AS sale_price
            FROM "Booking" b
            JOIN "Plot" p ON p."id" = b."plotId"
            JOIN "Block" bl ON bl."id" = p."blockId"
            JOIN "Customer" c ON c."id" = b."customerId"
            ${whereClause}
          ),
          kpi_summary AS (
            SELECT
              COUNT(*)::bigint AS "totalPlotsSold",
              COALESCE(SUM(sale_price), 0)::float AS "totalRevenuePkr",
              COUNT(*) FILTER (WHERE "bookingDate" >= ${pktBoundaries.startOfToday} AND "bookingDate" < ${pktBoundaries.startOfTomorrow})::bigint AS "todayPlotsSold",
              COALESCE(SUM(sale_price) FILTER (WHERE "bookingDate" >= ${pktBoundaries.startOfToday} AND "bookingDate" < ${pktBoundaries.startOfTomorrow}), 0)::float AS "todayRevenuePkr"
            FROM all_sales
          ),
          top_closer AS (
            SELECT "createdByAdminId", COUNT(*)::bigint AS cnt, COALESCE(SUM(sale_price), 0)::float AS rev
            FROM all_sales
            GROUP BY "createdByAdminId"
            ORDER BY cnt DESC, rev DESC
            LIMIT 1
          ),
          category_summary AS (
            SELECT "category"::text AS "category", COUNT(*)::bigint AS cnt, COALESCE(SUM(sale_price), 0)::float AS rev
            FROM all_sales
            GROUP BY "category"
          ),
          paged_rows AS (
            SELECT
              "id", "bookingDate", "plotId", "paymentType", "installmentPlan",
              "createdByAdminId", "plotNumber", "blockId", "blockName",
              "category", "size", "price"::float, "cid", "customerName",
              "membershipNo", "registrationStatus", sale_price::float
            FROM all_sales
            ORDER BY "bookingDate" DESC
            LIMIT ${pageSize} OFFSET ${offset}
          )
          SELECT
            (SELECT row_to_json(k) FROM kpi_summary k) AS kpis,
            (SELECT row_to_json(tc) FROM top_closer tc) AS top_closer,
            (SELECT COALESCE(json_agg(cs), '[]'::json) FROM category_summary cs) AS categories,
            (SELECT COALESCE(json_agg(pr), '[]'::json) FROM paged_rows pr) AS rows
        `;

        const queryResult = await tx.$queryRaw<Array<{
          kpis: {
            totalPlotsSold: number | string | bigint;
            totalRevenuePkr: number | string | null;
            todayPlotsSold: number | string | bigint;
            todayRevenuePkr: number | string | null;
          } | null;
          top_closer: {
            createdByAdminId: string;
            cnt: number | string | bigint;
            rev: number | string | null;
          } | null;
          categories: Array<{
            category: string;
            cnt: number | string | bigint;
            rev: number | string | null;
          }> | null;
          rows: Array<{
            id: string;
            bookingDate: string | Date;
            plotId: string;
            paymentType: string;
            installmentPlan: any;
            createdByAdminId: string;
            plotNumber: string;
            blockId: string;
            blockName: string;
            category: string;
            size: string;
            price: number;
            cid: string;
            customerName: string;
            membershipNo: string | null;
            registrationStatus: string;
            sale_price: number;
          }> | null;
        }>>`
          ${consolidatedSql}
        `;

        const resRow = queryResult[0];
        const kpisData = resRow?.kpis;
        const totalPlotsSold = Number(kpisData?.totalPlotsSold ?? 0);
        const totalRevenuePkr = Number(kpisData?.totalRevenuePkr ?? 0);
        const todayPlotsSold = Number(kpisData?.todayPlotsSold ?? 0);
        const todayRevenuePkr = Number(kpisData?.todayRevenuePkr ?? 0);

        if (totalPlotsSold === 0) {
          return this.emptyResult();
        }

        const topCloserRows = resRow?.top_closer ? [resRow.top_closer] : [];
        const categoryRows = resRow?.categories || [];
        const rows = resRow?.rows || [];

        // ── Step 4: Load admin names for the current page only ──
        const uniqueAdminIds = [...new Set(rows.map(r => r.createdByAdminId).filter(Boolean))];
        const adminMap = new Map<string, { id: string; username: string; fullName: string; role: 'super_admin' | 'sub_admin' }>();

        if (uniqueAdminIds.length > 0) {
          const adminUsers = await tx.adminUser.findMany({
            where: { OR: [{ id: { in: uniqueAdminIds } }, { username: { in: uniqueAdminIds } }] },
            select: { id: true, username: true, fullName: true, role: true },
          });
          for (const u of adminUsers) {
            const role: 'super_admin' | 'sub_admin' = u.role === 'super_admin' ? 'super_admin' : 'sub_admin';
            const info = { id: u.id, username: u.username, fullName: u.fullName, role };
            adminMap.set(u.id, info);
            adminMap.set(u.username, info);
          }
        }

        // ── Resolve top closer admin name ──
        let topCloser: { id: string; name: string; count: number; revenuePkr: number } | null = null;
        if (topCloserRows.length > 0) {
          const tc = topCloserRows[0];
          // Load the top closer admin if not already in adminMap
          let tcAdmin = adminMap.get(tc.createdByAdminId);
          if (!tcAdmin && ['admin', 'admin-1', 'superadmin', 'super_admin'].includes(String(tc.createdByAdminId || '').toLowerCase())) {
            tcAdmin = { id: tc.createdByAdminId, username: 'admin', fullName: 'Super Administrator', role: 'super_admin' };
          }
          if (!tcAdmin) {
            const tcUser = await tx.adminUser.findFirst({
              where: { OR: [{ id: tc.createdByAdminId }, { username: tc.createdByAdminId }] },
              select: { id: true, username: true, fullName: true, role: true },
            });
            if (tcUser) {
              const role: 'super_admin' | 'sub_admin' = tcUser.role === 'super_admin' ? 'super_admin' : 'sub_admin';
              tcAdmin = { id: tcUser.id, username: tcUser.username, fullName: tcUser.fullName, role };
            }
          }
          topCloser = {
            id: tcAdmin?.id || tc.createdByAdminId,
            name: tcAdmin?.fullName || tcAdmin?.username || tc.createdByAdminId,
            count: Number(tc.cnt),
            revenuePkr: Number(tc.rev ?? 0),
          };
        }

        // ── Build category breakdown ──
        const salesByCategory: Record<string, { count: number; revenuePkr: number }> = {};
        for (const catRow of categoryRows) {
          salesByCategory[catRow.category] = {
            count: Number(catRow.cnt),
            revenuePkr: Number(catRow.rev ?? 0),
          };
        }

        // ── Step 5: Transform rows to SalesHistoryItem ──
        const items: SalesHistoryItem[] = rows.map((r) => {
          const bookingDate = new Date(r.bookingDate);
          const price = Number(r.sale_price || 0);

          const isSuperAdminId = ['admin', 'admin-1', 'superadmin', 'super_admin'].includes(String(r.createdByAdminId || '').toLowerCase());
          const officerRole: 'super_admin' | 'sub_admin' = isSuperAdminId ? 'super_admin' : 'sub_admin';
          const officer = adminMap.get(r.createdByAdminId) || {
            id: r.createdByAdminId,
            username: isSuperAdminId ? 'admin' : r.createdByAdminId,
            fullName: isSuperAdminId ? 'Super Administrator' : r.createdByAdminId,
            role: officerRole,
          };

          const isRegistered = r.registrationStatus === 'complete';
          const registrationStatusLabel: 'Needs registration' | 'Portal issued' = isRegistered
            ? 'Portal issued'
            : 'Needs registration';

          return {
            id: r.id,
            auditId: r.id,
            timestamp: bookingDate.toISOString(),
            dateStr: bookingDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Karachi' }),
            timeStr: bookingDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Karachi' }),
            plotId: r.plotId,
            plotNumber: r.plotNumber,
            blockId: r.blockId,
            blockName: r.blockName || r.blockId || '—',
            category: r.category as PlotCategory,
            size: r.size,
            price,
            customerId: r.cid,
            customerName: r.customerName,
            membershipNo: r.membershipNo || '—',
            paymentType: r.paymentType === 'one_time' ? 'one_time' : 'installment',
            sellerAdminId: officer.id,
            sellerAdminName: officer.fullName || officer.username || r.createdByAdminId,
            sellerAdminRole: officer.role,
            registrationStatusLabel,
          };
        });

        return {
          ok: true,
          items,
          total: totalPlotsSold,
          page,
          pageSize,
          kpis: {
            totalPlotsSold,
            totalRevenuePkr,
            todayPlotsSold,
            todayRevenuePkr,
            topCloser,
            salesByCategory,
          },
        };
      });
    } catch (error) {
      this.logger.error('Sales history query failed', error instanceof Error ? error.stack : error);
      if (error instanceof ForbiddenException) {
        throw error;
      }
      return {
        ok: false,
        items: [],
        kpis: this.emptyResult().kpis,
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Sales history failed to load.',
      };
    }
  }

  private emptyResult() {
    return {
      ok: true,
      items: [],
      total: 0,
      page: 1,
      pageSize: 10,
      kpis: {
        totalPlotsSold: 0,
        totalRevenuePkr: 0,
        todayPlotsSold: 0,
        todayRevenuePkr: 0,
        topCloser: null,
        salesByCategory: {},
      },
    };
  }
}

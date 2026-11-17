import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MemoryCacheService } from '../common/cache/memory-cache.service';

@Injectable()
export class BlocksService {
  constructor(
    private prisma: PrismaService,
    private cache: MemoryCacheService,
  ) {}

  async findAll(session: any) {
    const role = session.role;
    const assignedBlocks: string[] = session.assignedBlocks || [];

    if (role !== 'super_admin' && assignedBlocks.length === 0) {
      return [];
    }

    const cacheKey = `blocks:${role}:${assignedBlocks.slice().sort().join(',')}`;
    const cached = await this.cache.get<any[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const whereClause =
      role === 'super_admin'
        ? Prisma.sql``
        : Prisma.sql`WHERE b.id IN (${Prisma.join(assignedBlocks)})`;

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const blocks = await tx.$queryRaw<
        Array<{
          id: string;
          name: string;
          description: string | null;
          totalPlots: number;
          totalCount: number;
          availableCount: number;
          reservedCount: number;
          bookedCount: number;
          allottedCount: number;
          amenityCount: number;
          disputedCount: number;
          adjustmentCount: number;
          suspendedCustomerCount: number;
          reservationConflictCount: number;
          amenities: string[] | null;
        }>
      >`
        SELECT 
          b.id,
          b.name,
          b.description,
          COUNT(p.id) FILTER (WHERE p.category != 'amenity')::int as "totalPlots",
          COUNT(p.id) FILTER (WHERE p.category != 'amenity')::int as "totalCount",
          COUNT(p.id) FILTER (WHERE p.category != 'amenity' AND p.status = 'available' AND p."isAdjustment" = false)::int as "availableCount",
          COUNT(p.id) FILTER (WHERE p.category != 'amenity' AND p.status = 'reserved' AND p."isAdjustment" = false)::int as "reservedCount",
          COUNT(p.id) FILTER (WHERE p.category != 'amenity' AND p.status = 'booked' AND p."isAdjustment" = false)::int as "bookedCount",
          COUNT(p.id) FILTER (WHERE p.category != 'amenity' AND p.status = 'allotted' AND p."isAdjustment" = false)::int as "allottedCount",
          COUNT(p.id) FILTER (WHERE p.category = 'amenity')::int as "amenityCount",
          COUNT(p.id) FILTER (WHERE p.category != 'amenity' AND p.status = 'disputed' AND p."isAdjustment" = false)::int as "disputedCount",
          COUNT(p.id) FILTER (WHERE p.category != 'amenity' AND p."isAdjustment" = true)::int as "adjustmentCount",
          COUNT(p.id) FILTER (WHERE p.category != 'amenity' AND c."accountStatus" = 'suspended')::int as "suspendedCustomerCount",
          COUNT(DISTINCT conf."plotId")::int as "reservationConflictCount",
          ARRAY_REMOVE(ARRAY_AGG(DISTINCT p."amenityName"), NULL) as amenities
        FROM "Block" b
        LEFT JOIN "Plot" p ON p."blockId" = b.id
        LEFT JOIN "Customer" c ON c.id = p."currentOwnerId"
        LEFT JOIN (
          SELECT r."plotId"
          FROM "Reservation" r
          WHERE r.status = 'active' AND r."validUntil" > NOW()
          GROUP BY r."plotId"
          HAVING COUNT(r.id) > 1
        ) conf ON conf."plotId" = p.id
        ${whereClause}
        GROUP BY b.id, b.name, b.description
        ORDER BY b.id ASC
      `;

      return blocks.map((block) => {
        return {
          id: block.id,
          name: block.name,
          description: block.description,
          totalPlots: block.totalPlots,
          totalCount: block.totalCount,
          availableCount: block.availableCount,
          reservedCount: block.reservedCount,
          bookedCount: block.bookedCount,
          allottedCount: block.allottedCount,
          amenityCount: block.amenityCount,
          disputedCount: block.disputedCount,
          adjustmentCount: block.adjustmentCount,
          suspendedCustomerCount: block.suspendedCustomerCount,
          reservationConflictCount: block.reservationConflictCount,
          amenities:
            block.amenities && block.amenities.length > 0
              ? block.amenities
              : ['Central Park', 'Community Mosque'],
        };
      });
    });

    // Cache with a 30-second TTL
    await this.cache.set(cacheKey, result, 30000);
    return result;
  }

  /**
   * Invalidate blocks cache when plots or blocks change
   */
  async invalidateCache(): Promise<void> {
    await this.cache.invalidatePrefix('blocks:');
  }
}

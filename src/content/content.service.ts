import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { CreateContentBlockDto } from './dto/create-content-block.dto';
import { SaveContentBlockDto } from './dto/save-content-block.dto';
import { ContentSection } from '@prisma/client';

function normalizeImagePath(raw: string | null | undefined): string {
  if (!raw) return '';
  let str = String(raw).trim();
  if (!str) return '';

  if (/^https?:\/\//i.test(str)) {
    return str;
  }

  str = str.replace(/\\/g, '/');

  const publicIndex = str.toLowerCase().indexOf('/public/');
  if (publicIndex !== -1) {
    str = str.substring(publicIndex + '/public'.length);
  } else if (str.toLowerCase().startsWith('public/')) {
    str = str.substring('public'.length);
  }

  str = str.replace(/^[a-zA-Z]:/, '');

  if (/card\s*6/i.test(str) && /plan/i.test(str)) {
    return '/new assests/our plan assests/card 6.png';
  }

  if (!str.startsWith('/')) {
    str = '/' + str;
  }

  return str;
}

const EVENT1_DEFAULT_GALLERY = [
  '/new assests/Events and media/event1/WhatsApp Image 2026-09-06 at 3.10.12 PM.jpeg',
  '/new assests/Events and media/event1/QAS07025.JPG_202609031129.jpeg',
  '/new assests/Events and media/event1/QAS07031.JPG_2K_202609031134.jpeg',
  '/new assests/Events and media/event1/QAS07033.JPG_2K_202609031135.jpeg',
  '/new assests/Events and media/event1/QAS07562_improved.png',
  '/new assests/Events and media/event1/QAS07590_glow.png',
  '/new assests/Events and media/event1/QAS07600.png_2K_202609031145.jpeg',
  '/new assests/Events and media/event1/QAS07627.JPG_202609031125.jpeg',
];

@Injectable()
export class ContentService {
  private readonly publicCache = new Map<string, { timestamp: number; data: any }>();
  private readonly cacheTtlMs = 60 * 1000; // 60s short-term cache for repeated public reads

  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
  ) {}

  /**
   * 1. GET /content
   * List all CMS content blocks with optional section filtering ('plans' | 'events').
   * Returns optimistic concurrency version with each block.
   */
  async getContentBlocks(section?: 'plans' | 'events', session?: any, query?: any) {
    if (!session && (!query || !query.page)) {
      const cacheKey = section || 'all';
      const cached = this.publicCache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < this.cacheTtlMs) {
        return cached.data;
      }
    }

    const where: any = {};
    if (section && (section === 'plans' || section === 'events')) {
      where.section = section as ContentSection;
    }

    const rawPage = parseInt(query?.page || '1', 10);
    const page = (!isNaN(rawPage) && rawPage >= 1 && rawPage <= 10000) ? rawPage : 1;
    const rawPageSize = parseInt(query?.pageSize || '10', 10);
    const pageSize = (!isNaN(rawPageSize) && rawPageSize >= 1 && rawPageSize <= 100) ? rawPageSize : 10;
    const skip = (page - 1) * pageSize;

    let blocks;
    let total;

    if (session) {
      [blocks, total] = await this.prisma.withScopedSession(session, async (tx) => {
        return Promise.all([
          tx.contentBlock.findMany({
            where,
            orderBy: [{ lastModifiedAt: 'desc' }, { id: 'asc' }],
            skip,
            take: pageSize,
          }),
          tx.contentBlock.count({ where }),
        ]);
      });
    } else {
      [blocks, total] = await this.prisma.withScopedSession({ role: 'public_anon' }, async (tx) => {
        return Promise.all([
          tx.contentBlock.findMany({
            where,
            orderBy: [{ lastModifiedAt: 'desc' }, { id: 'asc' }],
            skip,
            take: pageSize,
          }),
          tx.contentBlock.count({ where }),
        ]);
      });
    }

    const enriched = blocks.map((block) => {
      let metadata = block.metadata;
      if (metadata && typeof metadata === 'object') {
        const m = { ...(metadata as Record<string, any>) };
        if (block.id === 'plan-02-kanal') {
          const isR2Url = m.imageUrl && (m.imageUrl.includes('r2.cloudflarestorage.com') || m.imageUrl.includes('prime-view/'));
          if (!m.imageUrl || (!isR2Url && (m.imageUrl.includes('sample.jpg') || m.imageUrl.includes('cloudinary')))) {
            m.imageUrl = '/new assests/our plan assests/card 6.png';
          } else {
            m.imageUrl = normalizeImagePath(m.imageUrl);
          }
        } else if (block.id === 'event-pre-launch-ceremony' || block.id.includes('pre-launch')) {
          const isR2Url = m.imageUrl && (m.imageUrl.includes('r2.cloudflarestorage.com') || m.imageUrl.includes('prime-view/'));
          if (!m.imageUrl || (!isR2Url && (m.imageUrl.includes('sample.jpg') || m.imageUrl.includes('QAS07562')))) {
            m.imageUrl = '/new assests/Events and media/event1/QAS07033.JPG_2K_202609031135.jpeg';
          } else {
            m.imageUrl = normalizeImagePath(m.imageUrl);
          }
          if (!Array.isArray(m.galleryImages) || m.galleryImages.length === 0 || (m.galleryImages.length === 1 && m.galleryImages[0].includes('sample'))) {
            m.galleryImages = EVENT1_DEFAULT_GALLERY;
          } else {
            m.galleryImages = m.galleryImages.map((g: string) => normalizeImagePath(g));
          }
        } else {
          if (typeof m.imageUrl === 'string') {
            m.imageUrl = normalizeImagePath(m.imageUrl);
          }
          if (Array.isArray(m.galleryImages)) {
            m.galleryImages = m.galleryImages.map((g: string) => normalizeImagePath(g));
          }
        }
        metadata = m;
      }

      return {
        ...block,
        version: block.version ?? 1,
        metadata,
        lockedBy: null,
        lockedAt: null,
        lockedByName: null,
      };
    });

    const result = { ok: true, blocks: enriched, total, page, pageSize };
    if (!session && (!query || !query.page)) {
      this.publicCache.set(section || 'all', { timestamp: Date.now(), data: result });
    }
    return result;
  }

  sanitizeMetadataImages(metadata?: any) {
    if (!metadata || typeof metadata !== 'object') return metadata;
    const next = { ...metadata };
    if (typeof next.imageUrl === 'string') {
      const normalized = normalizeImagePath(next.imageUrl);
      if (normalized) {
        next.imageUrl = normalized;
      } else {
        delete next.imageUrl;
      }
    } else if (next.imageUrl === null || next.imageUrl === undefined || next.imageUrl === '') {
      delete next.imageUrl;
    }

    if (typeof next.videoUrl === 'string') {
      const trimmed = next.videoUrl.trim();
      if (trimmed) {
        next.videoUrl = trimmed;
      } else {
        delete next.videoUrl;
      }
    } else if (next.videoUrl === null || next.videoUrl === undefined || next.videoUrl === '') {
      delete next.videoUrl;
    }

    if (Array.isArray(next.galleryImages)) {
      next.galleryImages = next.galleryImages
        .filter((item: any) => typeof item === 'string' && item.trim())
        .map((item: string) => normalizeImagePath(item.trim()))
        .filter(Boolean)
        .slice(0, 9);
    } else if (next.galleryImages === null || next.galleryImages === undefined) {
      delete next.galleryImages;
    }

    const sanitizeCrop = (crop: any): any => {
      if (!crop || typeof crop !== 'object') return undefined;
      const x = typeof crop.x === 'number' && !isNaN(crop.x) ? Math.min(Math.max(crop.x, 0), 100) : 0;
      const y = typeof crop.y === 'number' && !isNaN(crop.y) ? Math.min(Math.max(crop.y, 0), 100) : 0;
      const width = typeof crop.width === 'number' && !isNaN(crop.width) ? Math.min(Math.max(crop.width, 1), 100) : 100;
      const height = typeof crop.height === 'number' && !isNaN(crop.height) ? Math.min(Math.max(crop.height, 1), 100) : 100;
      const naturalWidth = typeof crop.naturalWidth === 'number' && !isNaN(crop.naturalWidth) ? Math.round(crop.naturalWidth) : undefined;
      const naturalHeight = typeof crop.naturalHeight === 'number' && !isNaN(crop.naturalHeight) ? Math.round(crop.naturalHeight) : undefined;
      const aspectRatio = crop.aspectRatio === '16:9' ? '16:9' : '3:2';
      return {
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        width: Number(width.toFixed(4)),
        height: Number(height.toFixed(4)),
        ...(naturalWidth ? { naturalWidth } : {}),
        ...(naturalHeight ? { naturalHeight } : {}),
        aspectRatio,
      };
    };

    if (next.imageAdjustment && typeof next.imageAdjustment === 'object') {
      const zoom = typeof next.imageAdjustment.zoom === 'number' && !isNaN(next.imageAdjustment.zoom)
        ? Math.min(Math.max(Number(next.imageAdjustment.zoom), 0.5), 5)
        : 1;
      const x = typeof next.imageAdjustment.x === 'number' && !isNaN(next.imageAdjustment.x)
        ? Math.min(Math.max(Number(next.imageAdjustment.x), -100), 100)
        : 0;
      const y = typeof next.imageAdjustment.y === 'number' && !isNaN(next.imageAdjustment.y)
        ? Math.min(Math.max(Number(next.imageAdjustment.y), -100), 100)
        : 0;
      const adjObj: any = { zoom, x, y };
      if (next.imageAdjustment.crop && typeof next.imageAdjustment.crop === 'object') {
        const c = sanitizeCrop(next.imageAdjustment.crop);
        if (c) adjObj.crop = c;
      }
      next.imageAdjustment = adjObj;
    } else if (next.imageAdjustment === null || next.imageAdjustment === undefined) {
      delete next.imageAdjustment;
    }

    if (next.galleryAdjustments && typeof next.galleryAdjustments === 'object' && !Array.isArray(next.galleryAdjustments)) {
      const sanitized: Record<string, any> = {};
      const validImages = Array.isArray(next.galleryImages) ? new Set(next.galleryImages) : new Set();
      for (const [imgKey, adj] of Object.entries(next.galleryAdjustments)) {
        if (typeof imgKey === 'string' && imgKey.trim() && adj && typeof adj === 'object') {
          const normKey = normalizeImagePath(imgKey.trim());
          if (validImages.size === 0 || validImages.has(normKey) || validImages.has(imgKey)) {
            const zoom = typeof (adj as any).zoom === 'number' && !isNaN((adj as any).zoom)
              ? Math.min(Math.max(Number((adj as any).zoom), 0.5), 5)
              : 1;
            const x = typeof (adj as any).x === 'number' && !isNaN((adj as any).x)
              ? Math.min(Math.max(Number((adj as any).x), -100), 100)
              : 0;
            const y = typeof (adj as any).y === 'number' && !isNaN((adj as any).y)
              ? Math.min(Math.max(Number((adj as any).y), -100), 100)
              : 0;
            const adjObj: any = { zoom, x, y };
            if ((adj as any).crop && typeof (adj as any).crop === 'object') {
              const c = sanitizeCrop((adj as any).crop);
              if (c) adjObj.crop = c;
            }
            sanitized[normKey] = adjObj;
          }
        }
      }
      if (Object.keys(sanitized).length > 0) {
        next.galleryAdjustments = sanitized;
      } else {
        delete next.galleryAdjustments;
      }
    } else if (next.galleryAdjustments === null || next.galleryAdjustments === undefined) {
      delete next.galleryAdjustments;
    }

    return next;
  }

  /**
   * 2. POST /content/:id/lock or /content/blocks/:id/lock
   * @deprecated CMS editing locks are retired. Optimistic Concurrency Control is active.
   * Retained as a safe no-op for backward compatibility during rolling deployments.
   */
  async acquireContentLock(blockId: string, session: any) {
    if (session.role !== 'super_admin' && !session.permissions?.can_edit_content) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to edit CMS content blocks.',
      });
    }

    const block = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.contentBlock.findUnique({ where: { id: blockId } });
    });

    if (!block) {
      throw new NotFoundException({
        error: 'CONTENT_BLOCK_NOT_FOUND',
        message: 'Content block not found.',
      });
    }

    return {
      ok: true,
      deprecated: true,
      message: 'CMS editing locks have been retired. Optimistic Concurrency Control is active.',
      block: {
        ...block,
        version: block.version ?? 1,
        lockedBy: null,
        lockedAt: null,
        lockedByName: null,
      },
    };
  }

  /**
   * 3. POST /content/:id/release-lock or DELETE /content/:id/lock
   * @deprecated CMS editing locks are retired. Optimistic Concurrency Control is active.
   * Retained as a safe no-op for backward compatibility during rolling deployments.
   */
  async releaseContentLock(blockId: string, session: any) {
    return {
      ok: true,
      deprecated: true,
      message: 'CMS editing locks have been retired. No lock release required.',
    };
  }

  /**
   * 4. POST /content/:id/save or /content/blocks/:id/save
   * Save updates to a content block atomically using Optimistic Concurrency Control (OCC).
   */
  async saveContentBlock(blockId: string, dto: SaveContentBlockDto, session: any) {
    if (session.role !== 'super_admin' && !session.permissions?.can_edit_content) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to edit CMS content blocks.',
      });
    }

    if (dto.version === undefined || dto.version === null || typeof dto.version !== 'number' || !Number.isInteger(dto.version) || dto.version < 1) {
      throw new BadRequestException({
        error: 'INVALID_VERSION',
        message: 'A valid integer version (>= 1) is required for optimistic concurrency control.',
      });
    }

    const now = new Date();

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const block = await tx.contentBlock.findUnique({ where: { id: blockId } });

      if (!block) {
        throw new NotFoundException({
          error: 'CONTENT_BLOCK_NOT_FOUND',
          message: 'Content block not found.',
        });
      }

      const existingMetadata = (block.metadata as Record<string, any>) || {};
      const incomingMetadata = (dto.metadata || {}) as Record<string, any>;
      const mergedMetadata: Record<string, any> = {
        ...existingMetadata,
        ...(dto.category ? { category: dto.category.trim() } : {}),
        ...incomingMetadata,
      };

      // If any field in incomingMetadata was explicitly passed as null, undefined, or empty string, remove it so deletions persist
      for (const [key, val] of Object.entries(incomingMetadata)) {
        if (val === null || val === undefined || val === '') {
          delete mergedMetadata[key];
        }
      }

      const updatedMetadata = await this.sanitizeMetadataImages(mergedMetadata);

      const oldSnapshot = {
        title: block.title,
        subtitle: block.subtitle,
        content: block.content,
        metadata: block.metadata,
        version: block.version,
      };

      // Atomic conditional update requiring the stored version to match submitted version
      const updateResult = await tx.contentBlock.updateMany({
        where: {
          id: blockId,
          version: dto.version,
        },
        data: {
          title: dto.title !== undefined ? dto.title.trim() : block.title,
          subtitle: dto.subtitle !== undefined ? dto.subtitle.trim() : block.subtitle,
          content: dto.content !== undefined ? dto.content.trim() : block.content,
          metadata: updatedMetadata,
          version: { increment: 1 },
          lastModifiedBy: session.fullName || session.username,
          lastModifiedAt: now,
          lockedBy: null,
          lockedAt: null,
        },
      });

      if (updateResult.count === 0) {
        // Concurrency conflict or block deleted
        const latest = await tx.contentBlock.findUnique({ where: { id: blockId } });
        if (!latest) {
          throw new NotFoundException({
            error: 'CONTENT_BLOCK_NOT_FOUND',
            message: 'Content block not found.',
          });
        }

        throw new ConflictException({
          error: 'CONTENT_VERSION_CONFLICT',
          message: 'This content was modified by another administrator while you were editing. Please reload the latest version before saving.',
          currentVersion: latest.version,
          submittedVersion: dto.version,
        });
      }

      const updated = await tx.contentBlock.findUnique({ where: { id: blockId } });
      if (!updated) {
        throw new NotFoundException({
          error: 'CONTENT_BLOCK_NOT_FOUND',
          message: 'Content block not found after update.',
        });
      }

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'CONTENT_UPDATED',
          entityType: 'content',
          entityId: blockId,
          details: `Updated content block "${updated.title}" (${updated.section}) [v${updated.version}]`,
          oldValue: oldSnapshot,
          newValue: {
            title: updated.title,
            subtitle: updated.subtitle,
            content: updated.content,
            metadata: updated.metadata,
            version: updated.version,
          },
        },
      });

      return updated;
    });

    await this.realtime.broadcast('content', 'CONTENT_SAVED', {
      contentBlockId: blockId,
      version: result.version,
      modifiedBy: session.fullName || session.username,
    });

    this.publicCache.clear();

    return { ok: true, block: result };
  }

  /**
   * 5. POST /content
   * Create a new content block (plan or event) in the CMS. Initialized with version 1.
   */
  async createContentBlock(dto: CreateContentBlockDto, session: any) {
    if (session.role !== 'super_admin' && !session.permissions?.can_edit_content) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to create CMS content blocks.',
      });
    }

    if (!dto.title?.trim() || !dto.content?.trim()) {
      throw new BadRequestException({
        error: 'TITLE_AND_CONTENT_REQUIRED',
        message: 'Title and content are required.',
      });
    }

    const id = `${dto.section === 'plans' ? 'plan' : 'event'}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const now = new Date();

    const metadata = await this.sanitizeMetadataImages({
      category: dto.category?.trim() || (dto.section === 'plans' ? 'residential' : 'ceremony'),
      ...(dto.metadata || {}),
    });

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const created = await tx.contentBlock.create({
        data: {
          id,
          section: dto.section as ContentSection,
          title: dto.title.trim(),
          subtitle: dto.subtitle?.trim() || null,
          content: dto.content.trim(),
          metadata,
          version: 1,
          lastModifiedBy: session.fullName || session.username,
          lastModifiedAt: now,
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'CONTENT_CREATED',
          entityType: 'content',
          entityId: id,
          details: `Created new ${dto.section} content block: "${created.title}" [v1]`,
          newValue: created as any,
        },
      });

      return created;
    });

    await this.realtime.broadcast('content', 'CONTENT_CREATED', {
      contentBlockId: id,
      version: 1,
      createdBy: session.fullName || session.username,
    });

    this.publicCache.clear();

    return { ok: true, block: result };
  }

  /**
   * 6. DELETE /content/:id or /content/blocks/:id
   * Delete a content block from the CMS.
   */
  async deleteContentBlock(blockId: string, session: any) {
    if (session.role !== 'super_admin' && !session.permissions?.can_edit_content) {
      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'You do not have permission to delete CMS content blocks.',
      });
    }

    const block = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.contentBlock.findUnique({ where: { id: blockId } });
    });

    if (!block) {
      throw new NotFoundException({
        error: 'CONTENT_BLOCK_NOT_FOUND',
        message: 'Content block not found.',
      });
    }

    await this.prisma.withScopedSession(session, async (tx) => {
      await tx.contentBlock.delete({ where: { id: blockId } });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'CONTENT_DELETED',
          entityType: 'content',
          entityId: blockId,
          details: `Deleted ${block.section} content block: "${block.title}" [v${block.version}]`,
          oldValue: {
            title: block.title,
            section: block.section,
            version: block.version,
          },
        },
      });
    });

    await this.realtime.broadcast('content', 'CONTENT_DELETED', {
      contentBlockId: blockId,
      deletedBy: session.fullName || session.username,
    });

    this.publicCache.clear();

    return { ok: true };
  }
}

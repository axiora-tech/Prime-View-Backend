import {
  Injectable,
  Logger,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { CreateSubAdminDto } from './dto/create-sub-admin.dto';
import { UpdateSubAdminDto } from './dto/update-sub-admin.dto';
import { ResetAdminPasswordDto } from './dto/reset-admin-password.dto';
import { ChangeAdminPasswordDto } from './dto/change-admin-password.dto';
import { UpdateAdminProfileDto } from './dto/update-admin-profile.dto';
import { MODULE_REGISTRY } from '../common/constants/module-registry';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeService,
  ) {}

  /**
   * GET /admin/audit
   * Retrieve system activity audit logs (Super Admin exclusive).
   */
  async getAuditLogs(session: any, filters?: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Audit log inspection is strictly restricted to Super Administrators.',
      });
    }

    const where: any = {};
    if (filters?.actorId) where.actorId = filters.actorId;
    if (filters?.entityType) where.entityType = filters.entityType;
    if (filters?.action) where.action = filters.action;
    
    if (filters?.startDate || filters?.endDate) {
      where.timestamp = {};
      if (filters?.startDate) where.timestamp.gte = new Date(filters.startDate);
      if (filters?.endDate) {
        const end = new Date(filters.endDate);
        end.setDate(end.getDate() + 1);
        where.timestamp.lt = end;
      }
    }

    if (filters?.search) {
      where.OR = [
        { details: { contains: filters.search, mode: 'insensitive' } },
        { actorName: { contains: filters.search, mode: 'insensitive' } },
        { action: { contains: filters.search, mode: 'insensitive' } },
        { entityId: { contains: filters.search, mode: 'insensitive' } },
      ];
    }

    const parsedPageSize = Math.min(Number(filters?.pageSize) || 10, 10);
    const parsedPage = Math.max(1, Number(filters?.page) || 1);
    const skip = Math.max(0, (parsedPage - 1) * parsedPageSize);
    const take = parsedPageSize;

    let totalCount = 0;
    const logs = await this.prisma.withScopedSession(session, async (tx) => {
      const entries = await tx.auditEntry.findMany({
        where,
        skip,
        take,
        orderBy: [{ timestamp: 'desc' }, { id: 'asc' }],
        select: {
          id: true,
          timestamp: true,
          actorId: true,
          actorName: true,
          actorRole: true,
          action: true,
          entityType: true,
          entityId: true,
          details: true,
          oldValue: true,
          newValue: true,
        },
      });

      if (parsedPage === 1 && entries.length < take) {
        totalCount = entries.length;
      } else {
        totalCount = await tx.auditEntry.count({ where });
      }

      return entries.map((e) => {
        const hasDiff = e.oldValue !== null || e.newValue !== null;
        const { oldValue, newValue, ...rest } = e;
        return {
          ...rest,
          hasDiff,
        };
      });
    });

    return { ok: true, logs, totalCount, page: parsedPage, pageSize: parsedPageSize };
  }

  /**
   * GET /admin/audit/:id
   * Retrieve diff details (oldValue and newValue) for a single audit log entry (Super Admin exclusive).
   */
  async getAuditLogDiff(session: any, id: string) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Audit log inspection is strictly restricted to Super Administrators.',
      });
    }

    const log = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.auditEntry.findUnique({
        where: { id },
        select: {
          id: true,
          oldValue: true,
          newValue: true,
        },
      });
    });

    if (!log) {
      throw new NotFoundException({
        error: 'AUDIT_LOG_NOT_FOUND',
        message: 'Audit log entry not found.',
      });
    }

    return { ok: true, id: log.id, oldValue: log.oldValue, newValue: log.newValue };
  }

  /**
   * 1. GET /admin/sub-admins
   * Retrieve all Sub Administrators (Super Admin exclusive).
   */
  async getSubAdmins(session: any, query: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Sub Admin management is strictly restricted to Super Administrators.',
      });
    }

    const page = Math.max(1, parseInt(query?.page || '1', 10) || 1);
    const parsedSize = parseInt(query?.pageSize || '10', 10);
    const pageSize = Number.isFinite(parsedSize) ? Math.max(1, Math.min(100, parsedSize)) : 10;
    const skip = (page - 1) * pageSize;
    const where: any = { role: 'sub_admin' };

    if (query?.search) {
      where.OR = [
        { fullName: { contains: query.search, mode: 'insensitive' } },
        { username: { contains: query.search, mode: 'insensitive' } },
        { email: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query?.status && query.status !== 'all') {
      where.status = query.status.toLowerCase();
    }

    try {
      const { subAdmins, total } = await this.prisma.withScopedSession(session, async (tx) => {
        const total = await tx.adminUser.count({ where });
        if (total === 0) {
          return { subAdmins: [], total: 0 };
        }
        const subAdmins = await tx.adminUser.findMany({
          where,
          select: {
            id: true,
            username: true,
            email: true,
            fullName: true,
            designation: true,
            role: true,
            status: true,
            permissions: true,
            createdDate: true,
            lastLogin: true,
            assignments: {
              select: { blockId: true },
            },
          },
          orderBy: [{ createdDate: 'asc' }, { id: 'asc' }],
          skip,
          take: pageSize,
        });
        return { subAdmins, total };
      });

      const formatted = subAdmins.map((u) => {
        const perm = (u.permissions && typeof u.permissions === 'object') ? (u.permissions as any) : {};
        return {
          ...u,
          designation: u.designation || (u.role === 'super_admin' ? 'General Secretary' : ''),
          avatarUrl: perm.avatarUrl && perm.avatarUrl.startsWith('https://') ? perm.avatarUrl : '',
          phone: perm.phone || '',
          assignedBlocks: (u.assignments || []).map((a) => a.blockId),
        };
      });

      return {
        ok: true,
        subAdmins: formatted,
        total,
        page,
        pageSize,
      };
    } catch (error: any) {
      this.logger.error(`Failed to retrieve sub-admins: ${error?.message || 'Unknown error'}`);
      throw error;
    }
  }

  /**
   * 1b. GET /admin/blocks
   * Retrieve list of all blocks that exist in the Block table.
   */
  async getBlocks(session: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Block retrieval for staff management is restricted to Super Administrators.',
      });
    }

    const blocks = await this.prisma.withScopedSession(session, async (tx) =>
      tx.block.findMany({
        select: {
          id: true,
          name: true,
          description: true,
          totalPlots: true,
        },
        orderBy: { name: 'asc' },
      }),
    );
    return { ok: true, blocks };
  }

  /**
   * 2. POST /admin/sub-admins
   * Create a new Sub Administrator with specific permissions and block scoping.
   */
  async createSubAdmin(dto: CreateSubAdminDto, session: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Sub Admin creation is strictly restricted to Super Administrators.',
      });
    }

    const trimmedUsername = dto.username.trim().toLowerCase();
    const trimmedEmail = dto.email.trim().toLowerCase();
    const trimmedDesignation = dto.designation?.trim();

    if (!trimmedUsername || !trimmedEmail || !dto.fullName.trim() || !dto.password.trim() || !trimmedDesignation) {
      throw new BadRequestException({
        error: 'MISSING_REQUIRED_FIELDS',
        message: 'All fields (full name, designation, email, username, password) are required.',
      });
    }

    // Uniqueness checks
    const existingUser = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.adminUser.findFirst({
        where: {
          OR: [{ username: trimmedUsername }, { email: trimmedEmail }],
        },
      });
    });

    if (existingUser) {
      if (existingUser.username.toLowerCase() === trimmedUsername) {
        throw new ConflictException({
          error: 'USERNAME_TAKEN',
          message: `The username "${trimmedUsername}" is already taken.`,
        });
      }
      if (existingUser.email.toLowerCase() === trimmedEmail) {
        throw new ConflictException({
          error: 'EMAIL_ALREADY_IN_USE',
          message: `The email "${trimmedEmail}" is already registered.`,
        });
      }
    }

    const passwordHash = await bcrypt.hash(dto.password.trim(), 10);
    const sanitizedPermissions: Record<string, boolean> = {};
    for (const item of MODULE_REGISTRY) {
      sanitizedPermissions[item.key] = Boolean(dto.permissions?.[item.key as keyof typeof dto.permissions]);
    }
    if (sanitizedPermissions.can_book && sanitizedPermissions.can_reserve) {
      sanitizedPermissions.can_view_my_booking_requests = true;
    }

    const newAdminId = `admin-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const assignedBlocks = dto.assignedBlocks || [];

    // Verify all assigned blocks exist in the Block table
    if (assignedBlocks.length > 0) {
      const existingBlocks = await this.prisma.withScopedSession(session, async (tx) =>
        tx.block.findMany({
          where: { id: { in: assignedBlocks } },
          select: { id: true },
        }),
      );
      const existingBlockIds = new Set(existingBlocks.map((b) => b.id));
      const invalidBlocks = assignedBlocks.filter((bId) => !existingBlockIds.has(bId));
      if (invalidBlocks.length > 0) {
        throw new BadRequestException({
          error: 'INVALID_BLOCK',
          message: `The selected block (${invalidBlocks.join(', ')}) does not exist in the database.`,
        });
      }
    }

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const created = await tx.adminUser.create({
        data: {
          id: newAdminId,
          username: trimmedUsername,
          email: trimmedEmail,
          fullName: dto.fullName.trim(),
          designation: trimmedDesignation,
          passwordHash,
          role: 'sub_admin',
          status: 'active',
          permissions: sanitizedPermissions,
        },
      });

      if (assignedBlocks.length > 0) {
        await tx.blockAssignment.createMany({
          data: assignedBlocks.map((blockId) => ({
            adminId: newAdminId,
            blockId,
          })),
        });
      }

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'SUB_ADMIN_CREATED',
          entityType: 'sub_admin',
          entityId: newAdminId,
          details: `Created sub-admin ${created.fullName} (${created.username}) with scope: [${assignedBlocks.join(', ')}]`,
          newValue: {
            username: created.username,
            designation: created.designation,
            assignedBlocks,
            permissions: sanitizedPermissions,
          },
        },
      });

      return created;
    });

    await this.realtime.broadcast('sub_admins', 'SUB_ADMIN_CREATED', {
      adminId: result.id,
      username: result.username,
      fullName: result.fullName,
    });

    return {
      ok: true,
      subAdmin: {
        id: result.id,
        username: result.username,
        email: result.email,
        fullName: result.fullName,
        designation: result.designation || '',
        role: result.role,
        status: result.status,
        permissions: result.permissions,
        assignedBlocks,
      },
    };
  }

  /**
   * 3. PATCH /admin/sub-admins/:id
   * Update an existing Sub Administrator's permissions, assigned blocks, or status.
   */
  async updateSubAdmin(adminId: string, dto: UpdateSubAdminDto, session: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Sub Admin updates are strictly restricted to Super Administrators.',
      });
    }

    const targetUser = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.adminUser.findUnique({
        where: { id: adminId },
        include: { assignments: true },
      });
    });

    if (!targetUser) {
      throw new NotFoundException({
        error: 'SUB_ADMIN_NOT_FOUND',
        message: 'Sub-admin user not found.',
      });
    }

    if (targetUser.role === 'super_admin') {
      throw new BadRequestException({
        error: 'CANNOT_MODIFY_SUPER_ADMIN',
        message: 'Super Administrator accounts cannot be modified via sub-admin endpoints.',
      });
    }

    let cleanUsername: string | undefined = undefined;
    if (dto.username !== undefined && dto.username.trim().length > 0) {
      cleanUsername = dto.username.trim().toLowerCase().replace(/^@/, '');
      if (cleanUsername !== targetUser.username.toLowerCase()) {
        const existing = await this.prisma.withScopedSession(session, async (tx) =>
          tx.adminUser.findUnique({
            where: { username: cleanUsername },
          }),
        );
        if (existing && existing.id !== targetUser.id) {
          throw new BadRequestException({
            error: 'USERNAME_TAKEN',
            message: 'This username is already taken by another administrator.',
          });
        }
      }
    }

    const oldState = {
      username: targetUser.username,
      fullName: targetUser.fullName,
      designation: targetUser.designation,
      status: targetUser.status,
      assignedBlocks: targetUser.assignments.map((a) => a.blockId),
      permissions: targetUser.permissions,
    };

    const targetPermObj = (targetUser.permissions && typeof targetUser.permissions === 'object') ? (targetUser.permissions as any) : {};
    const updatedPermissions = dto.permissions
      ? MODULE_REGISTRY.reduce((acc, item) => {
          const key = item.key;
          acc[key] = dto.permissions?.[key as keyof typeof dto.permissions] !== undefined
            ? Boolean(dto.permissions[key as keyof typeof dto.permissions])
            : Boolean(targetPermObj[key]);
          return acc;
        }, {
          ...(targetPermObj.avatarUrl ? { avatarUrl: targetPermObj.avatarUrl } : {}),
          ...(targetPermObj.phone ? { phone: targetPermObj.phone } : {}),
        } as Record<string, any>)
      : targetUser.permissions;

    if (updatedPermissions && typeof updatedPermissions === 'object' && !Array.isArray(updatedPermissions)) {
      const permsObj = updatedPermissions as Record<string, any>;
      if (permsObj.can_book && permsObj.can_reserve) {
        permsObj.can_view_my_booking_requests = true;
      } else if (dto.permissions && (!dto.permissions.can_book || !dto.permissions.can_reserve)) {
        permsObj.can_view_my_booking_requests = false;
      }
    }

    let passwordHash: string | undefined = undefined;
    if (dto.password && dto.password.trim().length > 0) {
      passwordHash = await bcrypt.hash(dto.password.trim(), 10);
    }

    // Verify all assigned blocks exist in the Block table BEFORE altering assignments
    if (dto.assignedBlocks !== undefined && dto.assignedBlocks.length > 0) {
      const existingBlocks = await this.prisma.withScopedSession(session, async (tx) =>
        tx.block.findMany({
          where: { id: { in: dto.assignedBlocks } },
          select: { id: true },
        }),
      );
      const existingBlockIds = new Set(existingBlocks.map((b) => b.id));
      const invalidBlocks = dto.assignedBlocks.filter((bId) => !existingBlockIds.has(bId));
      if (invalidBlocks.length > 0) {
        throw new BadRequestException({
          error: 'INVALID_BLOCK',
          message: `The selected block (${invalidBlocks.join(', ')}) does not exist in the database.`,
        });
      }
    }

    const result = await this.prisma.withScopedSession(session, async (tx) => {
      const updated = await tx.adminUser.update({
        where: { id: adminId },
        data: {
          username: cleanUsername !== undefined ? cleanUsername : undefined,
          fullName: dto.fullName !== undefined ? dto.fullName.trim() : undefined,
          designation: dto.designation !== undefined ? dto.designation.trim() : undefined,
          status: dto.status !== undefined ? dto.status : undefined,
          passwordHash: passwordHash !== undefined ? passwordHash : undefined,
          permissions: updatedPermissions,
        },
      });

      let currentBlocks = targetUser.assignments.map((a) => a.blockId);
      if (dto.assignedBlocks !== undefined) {
        await tx.blockAssignment.deleteMany({ where: { adminId } });
        if (dto.assignedBlocks.length > 0) {
          await tx.blockAssignment.createMany({
            data: dto.assignedBlocks.map((blockId) => ({ adminId, blockId })),
          });
        }
        currentBlocks = dto.assignedBlocks;
      }

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'SUB_ADMIN_UPDATED',
          entityType: 'sub_admin',
          entityId: adminId,
          details: `Updated sub-admin ${updated.fullName} (${updated.username})`,
          oldValue: oldState,
          newValue: {
            fullName: updated.fullName,
            designation: updated.designation,
            status: updated.status,
            assignedBlocks: currentBlocks,
            permissions: updated.permissions,
          },
        },
      });

      return { user: updated, assignedBlocks: currentBlocks };
    });

    await this.realtime.broadcast('sub_admins', 'SUB_ADMIN_UPDATED', {
      adminId: result.user.id,
      username: result.user.username,
      status: result.user.status,
      assignedBlocks: result.assignedBlocks,
    });

    return {
      ok: true,
      subAdmin: {
        id: result.user.id,
        username: result.user.username,
        email: result.user.email,
        fullName: result.user.fullName,
        designation: result.user.designation || '',
        role: result.user.role,
        status: result.user.status,
        permissions: result.user.permissions,
        assignedBlocks: result.assignedBlocks,
      },
    };
  }

  private generatePortalPassword(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = crypto.randomBytes(14);
    let out = '';
    for (let i = 0; i < 14; i++) out += alphabet[bytes[i] % alphabet.length];
    return out;
  }

  /**
   * 4. POST /admin/sub-admins/:id/reset-password
   * Super Admin resets password of another administrator.
   */
  async resetAdminPassword(adminId: string, dto: ResetAdminPasswordDto = {}, session: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Admin password resets are strictly restricted to Super Administrators.',
      });
    }

    if (adminId === session.adminId) {
      throw new BadRequestException({
        error: 'CANNOT_RESET_OWN_PASSWORD_VIA_SUB_ADMIN',
        message: 'Super Administrators cannot reset their own password via this endpoint.',
      });
    }

    const targetUser = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.adminUser.findUnique({
        where: { id: adminId },
      });
    });

    if (!targetUser) {
      throw new NotFoundException({
        error: 'SUB_ADMIN_NOT_FOUND',
        message: 'Target admin user not found.',
      });
    }

    if (targetUser.role === 'super_admin') {
      throw new BadRequestException({
        error: 'CANNOT_MODIFY_SUPER_ADMIN',
        message: 'Super Administrator accounts cannot be modified via sub-admin endpoints.',
      });
    }

    const plain = (dto?.newPassword && dto.newPassword.trim().length >= 8)
      ? dto.newPassword.trim()
      : this.generatePortalPassword();

    const passwordHash = await bcrypt.hash(plain, 10);

    await this.prisma.withScopedSession(session, async (tx) => {
      await tx.adminUser.update({
        where: { id: adminId },
        data: {
          passwordHash,
          failedLoginAttempts: 0,
          lockedUntil: null,
        },
      });

      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'SUB_ADMIN_PASSWORD_RESET',
          entityType: 'sub_admin',
          entityId: adminId,
          details: `Password reset for sub-admin ${targetUser.fullName} (${targetUser.username})`,
        },
      });
    });

    return {
      ok: true,
      username: targetUser.username,
      newPassword: plain,
      adminId,
      message: `Password reset successfully for ${targetUser.username}.`,
    };
  }

  /**
   * 4b. DELETE /admin/sub-admins/:id
   * Super Admin permanently removes a sub-administrator account.
   */
  async deleteSubAdmin(adminId: string, session: any) {
    if (session.role !== 'super_admin') {
      throw new ForbiddenException({
        error: 'FORBIDDEN_SUPER_ADMIN_ONLY',
        message: 'Sub Admin deletion is strictly restricted to Super Administrators.',
      });
    }

    if (adminId === session.adminId) {
      throw new BadRequestException({
        error: 'CANNOT_DELETE_SELF',
        message: 'Super Administrators cannot delete their own account.',
      });
    }

    const targetUser = await this.prisma.withScopedSession(session, async (tx) => {
      const user = await tx.adminUser.findUnique({
        where: { id: adminId },
        include: { assignments: true },
      });

      if (!user) {
        throw new NotFoundException({
          error: 'SUB_ADMIN_NOT_FOUND',
          message: 'Sub-admin user not found.',
        });
      }

      if (user.role === 'super_admin') {
        throw new BadRequestException({
          error: 'CANNOT_DELETE_SUPER_ADMIN',
          message: 'Super Administrator accounts cannot be deleted.',
        });
      }

      const linkedBookingRequests = await tx.bookingRequest.count({
        where: { requestedByAdminId: adminId },
      });

      if (linkedBookingRequests > 0) {
        throw new ConflictException({
          error: 'SUB_ADMIN_HAS_BOOKING_REQUESTS',
          message:
            'This administrator cannot be deleted while linked booking requests exist. Suspend the account instead to preserve booking-request attribution.',
        });
      }

      // 1. Delete associated block assignments
      await tx.blockAssignment.deleteMany({
        where: { adminId },
      });

      // 2. Delete the administrator record
      await tx.adminUser.delete({
        where: { id: adminId },
      });

      // 3. Record audit entry for governance & compliance
      await tx.auditEntry.create({
        data: {
          actorId: session.adminId || session.username,
          actorName: session.fullName || session.username,
          actorRole: session.role,
          action: 'SUB_ADMIN_DELETED',
          entityType: 'sub_admin',
          entityId: adminId,
          details: `Deleted sub-admin ${user.fullName} (@${user.username})`,
          oldValue: {
            username: user.username,
            fullName: user.fullName,
            email: user.email,
            assignedBlocks: user.assignments.map((a) => a.blockId),
          },
        },
      });

      return user;
    });

    await this.realtime.broadcast('sub_admins', 'SUB_ADMIN_DELETED', {
      adminId,
      username: targetUser.username,
      fullName: targetUser.fullName,
    });

    return {
      ok: true,
      message: `Sub-administrator "${targetUser.fullName}" (@${targetUser.username}) has been permanently deleted.`,
    };
  }

  /**
   * 5. GET /admin/profile
   * Self-service admin profile details.
   */
  async getProfile(session: any) {
    const adminId = session.adminId;
    if (!adminId) {
      throw new UnauthorizedException('Invalid session');
    }

    const admin = await this.prisma.withScopedSession(session, async (tx) =>
      tx.adminUser.findUnique({
        where: { id: adminId },
        include: { assignments: true },
      }),
    );

    if (!admin) {
      throw new NotFoundException('Administrator account not found');
    }

    const permissionsObj = (admin.permissions && typeof admin.permissions === 'object') ? (admin.permissions as any) : {};
    return {
      ok: true,
      admin: {
        id: admin.id,
        username: admin.username,
        email: admin.email,
        fullName: admin.fullName,
        designation: admin.designation || (admin.role === 'super_admin' ? 'General Secretary' : ''),
        phone: permissionsObj.phone || '',
        avatarUrl: permissionsObj.avatarUrl && permissionsObj.avatarUrl.startsWith('https://') ? permissionsObj.avatarUrl : '',
        role: admin.role,
        status: admin.status,
        permissions: admin.permissions,
        assignedBlocks: admin.assignments.map((a) => a.blockId),
        createdDate: admin.createdDate,
        lastLogin: admin.lastLogin,
      },
    };
  }

  /**
   * PATCH /admin/profile
   * Self-service admin profile details update (fullName, email, phone, avatarUrl).
   */
  async updateProfile(dto: UpdateAdminProfileDto, session: any) {
    const adminId = session?.adminId;
    if (!adminId) {
      throw new UnauthorizedException('Invalid session');
    }

    return await this.prisma.withScopedSession(session, async (tx) => {
      const admin = await tx.adminUser.findUnique({
        where: { id: adminId },
        include: { assignments: true },
      });

      if (!admin) {
        throw new NotFoundException('Administrator account not found');
      }

      const cleanEmail = (dto.email !== undefined && dto.email.trim().length > 0)
        ? dto.email.trim().toLowerCase()
        : undefined;

      if (cleanEmail && cleanEmail !== admin.email.toLowerCase()) {
        const existing = await tx.adminUser.findUnique({
          where: { email: cleanEmail },
        });
        if (existing && existing.id !== admin.id) {
          throw new BadRequestException('Email address is already in use by another administrative account.');
        }
      }

      let cleanUsername: string | undefined = undefined;
      if (dto.username !== undefined && dto.username.trim().length > 0) {
        cleanUsername = dto.username.trim().toLowerCase().replace(/^@/, '');
        if (cleanUsername !== admin.username.toLowerCase()) {
          const existingUser = await tx.adminUser.findUnique({
            where: { username: cleanUsername },
          });
          if (existingUser && existingUser.id !== admin.id) {
            throw new BadRequestException('Username is already taken by another administrator.');
          }
        }
      }

      const rawName = dto.fullName ?? dto.name;
      const cleanFullName = (rawName !== undefined && rawName.trim().length > 0)
        ? rawName.trim()
        : undefined;

      const existingPermissions = (admin.permissions && typeof admin.permissions === 'object')
        ? { ...(admin.permissions as Record<string, any>) }
        : {};

      // Copy existing permission flags onto the saved object; ignore any can_* value sent by browser
      const permissionsToSave: Record<string, any> = {};
      for (const [key, val] of Object.entries(existingPermissions)) {
        if (key !== 'phone' && key !== 'avatarUrl') {
          permissionsToSave[key] = val;
        }
      }

      if (dto.phone !== undefined) {
        permissionsToSave.phone = dto.phone.trim();
      } else if (existingPermissions.phone !== undefined) {
        permissionsToSave.phone = existingPermissions.phone;
      }

      if (dto.avatarUrl !== undefined) {
        const trimmedAvatar = dto.avatarUrl.trim();
        if (trimmedAvatar.startsWith('data:') || trimmedAvatar.startsWith('blob:')) {
          throw new BadRequestException('Profile photos must be uploaded to storage. Data or blob URLs are not permitted.');
        }
        if (trimmedAvatar && !trimmedAvatar.startsWith('https://')) {
          throw new BadRequestException('Profile photo URL must be an https link.');
        }
        permissionsToSave.avatarUrl = trimmedAvatar;
      } else if (existingPermissions.avatarUrl !== undefined) {
        permissionsToSave.avatarUrl = existingPermissions.avatarUrl;
      }

      const cleanDesignation = dto.designation !== undefined
        ? dto.designation.trim()
        : undefined;

      // Write fullName, email, username, designation, and the permissions object
      const updated = await tx.adminUser.update({
        where: { id: adminId },
        data: {
          fullName: cleanFullName,
          email: cleanEmail,
          username: cleanUsername,
          designation: cleanDesignation !== undefined ? cleanDesignation : undefined,
          permissions: permissionsToSave,
        },
        include: { assignments: true },
      });

      return {
        ok: true,
        message: 'Profile details updated successfully.',
        admin: {
          id: updated.id,
          username: updated.username,
          email: updated.email,
          fullName: updated.fullName,
          designation: updated.designation || (updated.role === 'super_admin' ? 'General Secretary' : ''),
          phone: permissionsToSave.phone || '',
          avatarUrl: permissionsToSave.avatarUrl && permissionsToSave.avatarUrl.startsWith('https://') ? permissionsToSave.avatarUrl : '',
          role: updated.role,
          status: updated.status,
          permissions: updated.permissions,
          assignedBlocks: updated.assignments.map((a) => a.blockId),
          createdDate: updated.createdDate,
          lastLogin: updated.lastLogin,
        },
      };
    });
  }

  /**
   * 6. POST /admin/change-password
   * Administrator self-service password update.
   */
  async changeOwnPassword(dto: ChangeAdminPasswordDto, session: any) {
    const adminId = session?.adminId;
    if (!adminId) {
      throw new UnauthorizedException('Invalid session');
    }

    // Step B: Read administrator record in a short scoped session
    const admin = await this.prisma.withScopedSession(session, async (tx) => {
      return tx.adminUser.findUnique({
        where: { id: adminId },
      });
    });

    if (!admin) {
      throw new NotFoundException('Administrator account not found');
    }

    const originalHash = admin.passwordHash;

    // Step C: Perform CPU-bound bcrypt operations OUTSIDE database transactions
    const isValid = await bcrypt.compare(dto.oldPassword, originalHash);
    if (!isValid) {
      throw new BadRequestException({
        error: 'INVALID_CURRENT_PASSWORD',
        message: 'Current password does not match.',
      });
    }

    const passwordHash = await bcrypt.hash(dto.newPassword.trim(), 10);

    // Step D & E: Atomic conditional update (OCC) and audit entry in a single scoped transaction
    return await this.prisma.withScopedSession(session, async (tx) => {
      const updateResult = await tx.adminUser.updateMany({
        where: {
          id: adminId,
          passwordHash: originalHash,
        },
        data: {
          passwordHash,
          failedLoginAttempts: 0,
          lockedUntil: null,
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException({
          error: 'CONCURRENT_PASSWORD_CHANGE',
          message: 'Password was updated by another request. Please try again.',
        });
      }

      await tx.auditEntry.create({
        data: {
          actorId: admin.id,
          actorName: admin.fullName,
          actorRole: admin.role,
          action: 'ADMIN_PASSWORD_CHANGED',
          entityType: 'admin_user',
          entityId: admin.id,
          details: `Password changed by administrator ${admin.fullName} (${admin.username})`,
        },
      });

      return { ok: true, message: 'Password changed successfully.' };
    });
  }
}

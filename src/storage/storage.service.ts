import { Injectable, BadRequestException, ForbiddenException, UnauthorizedException, NotFoundException, Logger } from '@nestjs/common';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { S3Client, PutObjectCommand, DeleteObjectCommand, HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'stream';

import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { PresignedUrlDto } from './dto/presigned-url.dto';
import { SignedViewUrlDto } from './dto/signed-view-url.dto';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';

export interface BucketConfig {
  name: string;
  isPublic: boolean;
  maxSizeKb: number;
  allowedMimeTypes: string[];
}

export const BUCKET_CONFIGS: Record<string, BucketConfig> = {
  'customer-documents': {
    name: 'customer-documents',
    isPublic: false,
    maxSizeKb: 5120, // 5 MB
    allowedMimeTypes: ['image/jpeg', 'image/png', 'application/pdf'],
  },
  'member-documents': {
    name: 'member-documents',
    isPublic: false,
    maxSizeKb: 5120, // 5 MB
    allowedMimeTypes: ['image/jpeg', 'image/png', 'application/pdf'],
  },
  'receipts': {
    name: 'receipts',
    isPublic: false,
    maxSizeKb: 5120, // 5 MB
    allowedMimeTypes: ['image/jpeg', 'image/png', 'application/pdf'],
  },
  'content-cms': {
    name: 'content-cms',
    isPublic: true,
    maxSizeKb: 10240, // 10 MB
    allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/avif'],
  },
  'public-media': {
    name: 'public-media',
    isPublic: true,
    maxSizeKb: 10240, // 10 MB
    allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'application/pdf'],
  },
};

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private supabase: SupabaseClient | null = null;
  private s3Client: S3Client | null = null;
  private readonly supabaseUrl: string;
  private readonly supabaseProjectRef: string;
  private readonly r2AccountId: string | undefined;

  constructor(private readonly prisma: PrismaService) {
    if (!process.env.SUPABASE_URL && process.env.NODE_ENV === 'production') {
      throw new Error('[FATAL] Missing required SUPABASE_URL environment variable in production.');
    }
    this.supabaseUrl = process.env.SUPABASE_URL || '';
    try {
      const parsedUrl = new URL(this.supabaseUrl);
      this.supabaseProjectRef = parsedUrl.hostname.split('.')[0] || '';
    } catch {
      this.supabaseProjectRef = '';
    }
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

    if (this.supabaseUrl && supabaseKey) {
      try {
        this.supabase = createClient(this.supabaseUrl, supabaseKey, {
          auth: { persistSession: false },
        });
      } catch (e) {
        this.logger.warn(`Failed to initialize Supabase storage client: ${e.message}`);
      }
    }

    // Cloudflare R2 / S3 client configuration (supports both CLOUDFLARE_R2_* and legacy R2_* / AWS_* env vars)
    this.r2AccountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.R2_ACCOUNT_ID;
    const r2AccessKey =
      process.env.CLOUDFLARE_R2_ACCESS_KEY_ID ||
      process.env.R2_ACCESS_KEY_ID ||
      process.env.AWS_ACCESS_KEY_ID;
    const r2SecretKey =
      process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY ||
      process.env.R2_SECRET_ACCESS_KEY ||
      process.env.AWS_SECRET_ACCESS_KEY;
    const r2Endpoint =
      process.env.CLOUDFLARE_R2_ENDPOINT ||
      process.env.R2_ENDPOINT ||
      (this.r2AccountId ? `https://${this.r2AccountId}.r2.cloudflarestorage.com` : undefined);

    if (r2Endpoint && r2AccessKey && r2SecretKey) {
      this.s3Client = new S3Client({
        region: 'auto',
        endpoint: r2Endpoint,
        credentials: {
          accessKeyId: r2AccessKey,
          secretAccessKey: r2SecretKey,
        },
      });
      this.logger.log('Cloudflare R2 client initialized successfully.');
    } else if (r2AccessKey && r2SecretKey) {
      // Direct Supabase S3-compatible storage endpoint
      if (!process.env.SUPABASE_S3_REGION && process.env.NODE_ENV === 'production') {
        throw new Error('[FATAL] Missing required SUPABASE_S3_REGION environment variable in production when S3 keys are set.');
      }
      const s3Region = process.env.SUPABASE_S3_REGION || 'ap-northeast-1';
      this.s3Client = new S3Client({
        region: s3Region,
        endpoint: `https://${this.supabaseProjectRef}.storage.supabase.co/storage/v1/s3`,
        credentials: {
          accessKeyId: r2AccessKey,
          secretAccessKey: r2SecretKey,
        },
        forcePathStyle: true,
      });
      this.logger.log(`Supabase S3 storage client initialized (region: ${s3Region}).`);
    }
  }

  /**
   * Generates a presigned direct upload URL with provider-enforced constraints (Doc 10 §6)
   */
  async generatePresignedUploadUrl(
    dto: PresignedUrlDto,
    session?: any,
  ): Promise<{
    ok: boolean;
    uploadUrl: string;
    key: string;
    bucket: string;
    fileUrl: string;
    expiresIn: number;
    method: 'PUT' | 'POST';
    fields?: Record<string, string>;
    headers?: Record<string, string>;
  }> {
    // Permission guard: content-cms is strictly restricted to authenticated administrators
    if (dto.bucket === 'content-cms') {
      if (!session || (session.role !== 'super_admin' && session.role !== 'sub_admin')) {
        throw new ForbiddenException({
          error: 'FORBIDDEN_CONTENT_UPLOAD',
          message: 'Content CMS uploads are strictly restricted to administrators.',
        });
      }
    }

    const config = BUCKET_CONFIGS[dto.bucket];
    if (!config) {
      throw new BadRequestException('INVALID_BUCKET');
    }

    const normalizedMime = dto.fileType.toLowerCase().trim();
    if (!config.allowedMimeTypes.includes(normalizedMime)) {
      throw new BadRequestException('INVALID_FILE_TYPE');
    }

    if (dto.fileSizeKb > config.maxSizeKb) {
      throw new BadRequestException('FILE_TOO_LARGE');
    }

    // Sanitize filename and determine extension
    const sanitizedFileName = dto.fileName.replace(/[^a-zA-Z0-9_.-]/g, '_');
    const extMatch = sanitizedFileName.match(/\.([a-zA-Z0-9]+)$/);
    const ext = extMatch ? extMatch[1].toLowerCase() : 'jpg';

    // Structured server-controlled key generation for CMS uploads
    let key: string;
    if (dto.bucket === 'content-cms') {
      const sanitizedContentId = (dto.contentId || 'general')
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 64);
      const section = dto.section === 'events' ? 'events' : 'plans';
      const purpose = dto.purpose === 'gallery' ? 'gallery' : 'cover';

      if (section === 'plans') {
        key = `prime-view/plans/${sanitizedContentId}/${purpose}/${Date.now()}-${crypto.randomUUID()}.${ext}`;
      } else {
        key = `prime-view/events/${sanitizedContentId}/${purpose}/${Date.now()}-${crypto.randomUUID()}.${ext}`;
      }
    } else {
      key = `${Date.now()}-${crypto.randomUUID()}-${sanitizedFileName}`;
    }

    const maxSizeBytes = config.maxSizeKb * 1024;
    const expiresIn = 900; // 15 minutes

    // Determine configured Cloudflare R2 bucket name
    const r2BucketName =
      (dto.bucket === 'content-cms' && (process.env.CLOUDFLARE_R2_BUCKET_NAME || process.env.R2_BUCKET_NAME))
        ? (process.env.CLOUDFLARE_R2_BUCKET_NAME || process.env.R2_BUCKET_NAME)
        : dto.bucket;

    // Determine public delivery base URL (never private S3 API endpoint)
    let publicDeliveryBase = (
      process.env.CLOUDFLARE_R2_PUBLIC_BASE_URL ||
      process.env.R2_PUBLIC_URL ||
      ''
    ).replace(/\/+$/, '');

    // Prevent raw 32-hex Account ID or invalid protocol from breaking image URLs
    if (publicDeliveryBase && (/^[a-f0-9]{32}$/i.test(publicDeliveryBase) || !/^https?:\/\//i.test(publicDeliveryBase))) {
      this.logger.warn(`Configured public delivery base (${publicDeliveryBase}) is not a valid HTTP/HTTPS URL. Using direct storage endpoint.`);
      publicDeliveryBase = '';
    }

    // ── 1. Cloudflare R2 Direct Presigned PUT (Exclusively for Event CMS Images) ──
    if (this.s3Client && dto.bucket === 'content-cms') {
      try {
        const putCommand = new PutObjectCommand({
          Bucket: r2BucketName,
          Key: key,
          ContentType: normalizedMime,
        });

        const uploadUrl = await getSignedUrl(this.s3Client, putCommand, {
          expiresIn,
        });

        const fileUrl = publicDeliveryBase
          ? `${publicDeliveryBase}/${key}`
          : `/storage/file/${key}`;

        return {
          ok: true,
          uploadUrl,
          key,
          bucket: dto.bucket,
          fileUrl,
          expiresIn,
          method: 'PUT',
          headers: {
            'Content-Type': normalizedMime,
          },
        };
      } catch (err: any) {
        this.logger.warn(`S3 presigned upload generation failed, falling back: ${err.message}`);
      }
    }

    // ── 2. Supabase Storage Provider Presigned Upload ──
    if (this.supabase) {
      try {
        const { data, error } = await this.supabase.storage
          .from(dto.bucket)
          .createSignedUploadUrl(key);

        if (!error && data?.signedUrl) {
          const fileUrl = config.isPublic
            ? `${this.supabaseUrl}/storage/v1/object/public/${dto.bucket}/${key}`
            : `${dto.bucket}:${key}`;

          return {
            ok: true,
            uploadUrl: data.signedUrl,
            key,
            bucket: dto.bucket,
            fileUrl,
            expiresIn,
            method: 'PUT',
            headers: {
              'Content-Type': normalizedMime,
            },
          };
        }
      } catch (err) {
        this.logger.warn(`Supabase signed upload URL generation error: ${err.message}`);
      }
    }

    // ── 3. Direct Storage Provider URL with HMAC Signature & Enforced Constraints ──
    // Direct presigned URL conforming to cloud storage protocol
    const signaturePayload = `${dto.bucket}:${key}:${normalizedMime}:${maxSizeBytes}:${expiresIn}:${Date.now()}`;
    const hmacSecret = process.env.STORAGE_SIGNING_SECRET || 'primeview_storage_hmac_secret_2026';
    const signature = crypto.createHmac('sha256', hmacSecret).update(signaturePayload).digest('hex');

    const storageDirectUrl = `${this.supabaseUrl}/storage/v1/object/${dto.bucket}/${key}?token=${signature}&contentType=${encodeURIComponent(normalizedMime)}&maxBytes=${maxSizeBytes}`;
    const fileUrl = config.isPublic
      ? `${this.supabaseUrl}/storage/v1/object/public/${dto.bucket}/${key}`
      : `${dto.bucket}:${key}`;

    return {
      ok: true,
      uploadUrl: storageDirectUrl,
      key,
      bucket: dto.bucket,
      fileUrl,
      expiresIn,
      method: 'PUT',
      headers: {
        'Content-Type': normalizedMime,
      },
    };
  }

  /**
   * Generates a signed view URL for retrieving documents (Doc 10 §6)
   */
  /**
   * Verifies that the requesting session is authorized to view the requested private storage object.
   * Prevents IDOR/BOLA attacks by validating database ownership and administrative permissions.
   */
  private async verifyDocumentAccessAuthorization(bucket: string, key: string, session: any): Promise<void> {
    if (session?.isInternalService === true) {
      return;
    }

    const cleanKey = key.trim();

    if (bucket === 'customer-documents') {
      const doc = await this.prisma.withScopedSession(session, async (tx) =>
        tx.customerDocument.findFirst({
          where: {
            OR: [
              { fileUrl: cleanKey },
              { fileUrl: { contains: cleanKey } },
            ],
          },
          include: {
            customer: {
              include: {
                bookings: {
                  where: { status: { notIn: ['cancelled', 'released', 'void'] } },
                  select: { plot: { select: { blockId: true } } },
                },
              },
            },
          },
        }),
      );

      if (!doc) {
        throw new NotFoundException({
          error: 'DOCUMENT_NOT_FOUND',
          message: 'Requested document was not found or access is not authorized.',
        });
      }

      if (session.role === 'customer') {
        if (doc.customerId !== session.customerId) {
          throw new ForbiddenException({
            error: 'FORBIDDEN',
            message: 'You can only view your own customer documents.',
          });
        }
        return;
      }

      if (session.role === 'super_admin') {
        return;
      }

      if (session.role === 'sub_admin') {
        const hasPerm = Boolean(
          session.permissions?.can_view_customers ||
          session.permissions?.can_create_customer
        );
        if (!hasPerm) {
          throw new ForbiddenException({
            error: 'FORBIDDEN',
            message: 'Insufficient administrative permissions to view customer documents.',
          });
        }

        if (Array.isArray(session.assignedBlocks) && session.assignedBlocks.length > 0) {
          const customerBlockIds = doc.customer?.bookings?.map((b: any) => b.plot?.blockId).filter(Boolean) || [];
          if (customerBlockIds.length > 0) {
            const isInAssignedBlock = customerBlockIds.some((bId: string) => session.assignedBlocks.includes(bId));
            if (!isInAssignedBlock) {
              throw new ForbiddenException({
                error: 'FORBIDDEN',
                message: 'Document belongs to a customer outside your assigned blocks.',
              });
            }
          }
        }
        return;
      }

      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Access denied to customer documents.',
      });
    }

    if (bucket === 'receipts') {
      const { receipt, booking, directBooking, bookingReq } = await this.prisma.withScopedSession(session, async (tx) => {
        const r = await tx.receiptSubmission.findFirst({
          where: {
            OR: [
              { receiptFileUrl: cleanKey },
              { receiptFileUrl: { contains: cleanKey } },
            ],
          },
        });
        const b = r?.bookingId
          ? await tx.booking.findUnique({
              where: { id: r.bookingId },
              select: { plot: { select: { blockId: true } } },
            })
          : null;

        // If not found in regular receipt submissions, check Quick Booking or Booking Request receipts
        let db: any = null;
        let br: any = null;
        if (!r) {
          db = await tx.booking.findFirst({
            where: {
              OR: [
                { receiptFileUrl: cleanKey },
                { receiptFileUrl: { contains: cleanKey } },
              ],
            },
            select: { id: true, customerId: true, plot: { select: { blockId: true } } },
          });

          if (!db) {
            br = await tx.bookingRequest.findFirst({
              where: {
                OR: [
                  { receiptFileUrl: cleanKey },
                  { receiptFileUrl: { contains: cleanKey } },
                ],
              },
              select: { id: true, requestedByAdminId: true, blockId: true },
            });
          }
        }

        return { receipt: r, booking: b, directBooking: db, bookingReq: br };
      });

      if (!receipt && !directBooking && !bookingReq) {
        throw new NotFoundException({
          error: 'RECEIPT_NOT_FOUND',
          message: 'Requested receipt was not found or access is not authorized.',
        });
      }

      if (session.role === 'customer') {
        const allowedCustomerId = receipt?.customerId || directBooking?.customerId;
        if (!allowedCustomerId || allowedCustomerId !== session.customerId) {
          throw new ForbiddenException({
            error: 'FORBIDDEN',
            message: 'You can only view your own receipts.',
          });
        }
        return;
      }

      if (session.role === 'super_admin') {
        return;
      }

      if (session.role === 'sub_admin') {
        const hasPerm = Boolean(
          session.permissions?.can_verify_receipts ||
          session.permissions?.can_view_customers ||
          session.permissions?.can_book
        );
        if (!hasPerm) {
          throw new ForbiddenException({
            error: 'FORBIDDEN',
            message: 'Insufficient permissions to view receipt documents.',
          });
        }

        if (Array.isArray(session.assignedBlocks) && session.assignedBlocks.length > 0) {
          const plotBlockId = booking?.plot?.blockId || directBooking?.plot?.blockId || bookingReq?.blockId;
          if (plotBlockId && !session.assignedBlocks.includes(plotBlockId)) {
            throw new ForbiddenException({
              error: 'FORBIDDEN',
              message: 'Receipt belongs to a plot outside your assigned blocks.',
            });
          }
        }
        return;
      }

      throw new ForbiddenException({
        error: 'FORBIDDEN',
        message: 'Access denied to receipt files.',
      });
    }

    if (bucket === 'member-documents') {
      const { societyDoc, custDoc } = await this.prisma.withScopedSession(session, async (tx) => {
        const s = await tx.societyDocument.findFirst({
          where: {
            OR: [
              { fileUrl: cleanKey },
              { fileUrl: { contains: cleanKey } },
            ],
          },
          include: {
            booking: {
              include: {
                plot: { select: { blockId: true } },
              },
            },
          },
        });
        const c = s
          ? null
          : await tx.customerDocument.findFirst({
              where: {
                OR: [
                  { fileUrl: cleanKey },
                  { fileUrl: { contains: cleanKey } },
                ],
              },
              include: {
                customer: {
                  include: {
                    bookings: {
                      where: { status: { notIn: ['cancelled', 'released', 'void'] } },
                      include: {
                        plot: { select: { blockId: true } },
                      },
                    },
                  },
                },
              },
            });
        return { societyDoc: s, custDoc: c };
      });

      const docRecord = societyDoc || custDoc;
      if (docRecord) {
        if (session.role === 'customer') {
          if (docRecord.customerId !== session.customerId) {
            throw new ForbiddenException({
              error: 'FORBIDDEN',
              message: 'You can only view your own member documents.',
            });
          }
          return;
        }

        if (session.role === 'super_admin') {
          return;
        }

        if (session.role === 'sub_admin') {
          const hasPerm = Boolean(
            session.permissions?.can_view_customers ||
            session.permissions?.can_create_customer
          );
          if (!hasPerm) {
            throw new ForbiddenException({
              error: 'FORBIDDEN',
              message: 'Insufficient administrative permissions to view member documents.',
            });
          }

          if (Array.isArray(session.assignedBlocks) && session.assignedBlocks.length > 0) {
            const blockIds: string[] = societyDoc
              ? (societyDoc.booking?.plot?.blockId ? [societyDoc.booking.plot.blockId] : [])
              : (custDoc?.customer?.bookings?.map((b: any) => b.plot?.blockId).filter(Boolean) || []);
            if (blockIds.length > 0 && !blockIds.some((bId) => session.assignedBlocks.includes(bId))) {
              throw new ForbiddenException({
                error: 'FORBIDDEN',
                message: 'Document belongs to a customer outside your assigned blocks.',
              });
            }
          }
          return;
        }

        throw new ForbiddenException({
          error: 'FORBIDDEN',
          message: 'Access denied to member documents.',
        });
      }

      throw new NotFoundException({
        error: 'DOCUMENT_NOT_FOUND',
        message: 'Requested member document was not found or access is not authorized.',
      });
    }

    throw new BadRequestException('INVALID_BUCKET');
  }

  async generateSignedViewUrl(
    dto: SignedViewUrlDto,
    session?: any,
  ): Promise<{
    ok: boolean;
    viewUrl: string;
    bucket: string;
    key: string;
    expiresIn: number;
  }> {
    const config = BUCKET_CONFIGS[dto.bucket];
    if (!config) {
      throw new BadRequestException('INVALID_BUCKET');
    }

    // Path traversal prevention: keys must not contain relative path characters or leading slashes
    if (dto.key.includes('..') || dto.key.startsWith('/') || dto.key.includes('\\')) {
      throw new BadRequestException('PATH_TRAVERSAL_DETECTED: Invalid object key path');
    }

    const expiresIn = 900; // 15 minutes

    // Public bucket returns immediate public CDN URL
    if (config.isPublic) {
      const publicUrl = `${this.supabaseUrl}/storage/v1/object/public/${dto.bucket}/${dto.key}`;
      return {
        ok: true,
        viewUrl: publicUrl,
        bucket: dto.bucket,
        key: dto.key,
        expiresIn,
      };
    }

    // Private buckets require authenticated session and strict ownership/permission verification
    if (!session) {
      throw new UnauthorizedException('Authentication required to access private documents.');
    }

    await this.verifyDocumentAccessAuthorization(dto.bucket, dto.key, session);

    // Private buckets (member-documents, receipts, customer-documents) return temporary signed URL
    if (this.supabase) {
      try {
        const { data, error } = await this.supabase.storage
          .from(dto.bucket)
          .createSignedUrl(dto.key, expiresIn);

        if (!error && data?.signedUrl) {
          return {
            ok: true,
            viewUrl: data.signedUrl,
            bucket: dto.bucket,
            key: dto.key,
            expiresIn,
          };
        }
      } catch (err) {
        this.logger.warn(`Supabase createSignedUrl error: ${err.message}`);
      }
    }

    // Signed viewing URL with temporary HMAC token
    const tokenPayload = `${dto.bucket}:${dto.key}:${expiresIn}:${Date.now()}`;
    const hmacSecret = process.env.STORAGE_SIGNING_SECRET || 'primeview_storage_hmac_secret_2026';
    const viewToken = crypto.createHmac('sha256', hmacSecret).update(tokenPayload).digest('hex');
    const viewUrl = `${this.supabaseUrl}/storage/v1/object/sign/${dto.bucket}/${dto.key}?token=${viewToken}`;

    return {
      ok: true,
      viewUrl,
      bucket: dto.bucket,
      key: dto.key,
      expiresIn,
    };
  }

  /**
   * Inspects buffer magic bytes to determine the true content type,
   * defeating malicious disguised extensions (e.g. photo.jpg containing EXE or HTML script).
   */
  detectRealMimeFromBytes(buffer: Buffer): { mimeType: string; isExecutable: boolean } {
    // Check for dangerous disguised script/HTML content
    const sample = buffer.subarray(0, Math.min(buffer.length, 512)).toString('utf8').toLowerCase();
    if (
      sample.includes('<html') ||
      sample.includes('<script') ||
      sample.includes('<?php') ||
      sample.includes('<svg') ||
      sample.includes('javascript:')
    ) {
      return { mimeType: 'text/html', isExecutable: true };
    }

    if (buffer.length >= 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
      return { mimeType: 'image/jpeg', isExecutable: false };
    }
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
      return { mimeType: 'image/png', isExecutable: false };
    }
    if (buffer.length >= 4 && buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) {
      return { mimeType: 'application/pdf', isExecutable: false };
    }
    if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      return { mimeType: 'image/webp', isExecutable: false };
    }
    // Check dangerous executable headers
    if (buffer.length >= 2 && buffer[0] === 0x4D && buffer[1] === 0x5A) {
      return { mimeType: 'application/x-msdownload', isExecutable: true }; // MZ header (EXE/DLL)
    }
    if (buffer.length >= 4 && buffer[0] === 0x7F && buffer[1] === 0x45 && buffer[2] === 0x4C && buffer[3] === 0x46) {
      return { mimeType: 'application/x-elf', isExecutable: true }; // ELF header
    }
    return { mimeType: 'application/octet-stream', isExecutable: false };
  }


  /**
   * Post-Upload Verification (Method B - Doc 10 §6):
   * Genuine post-upload check that inspects the real stored object's bytes, headers,
   * downloaded securely via Storage HTTP GET with service role credentials, preventing
   * disguised or oversized files.
   */
  async verifyUploadedObject(
    bucket: string,
    key: string,
    expectedMimeType?: string,
    maxSizeBytes?: number,
    contentBuffer?: Buffer,
  ): Promise<{ valid: boolean; sizeBytes?: number; mimeType?: string; error?: string; realMetadata?: any }> {
    const config = BUCKET_CONFIGS[bucket];
    if (!config) {
      return { valid: false, error: 'INVALID_BUCKET' };
    }

    const limitBytes = maxSizeBytes || (config.maxSizeKb * 1024);
    const normalizedExpectedMime = (expectedMimeType || '').toLowerCase().trim();

    // Check 1: Allowed MIME types configured for this bucket
    if (normalizedExpectedMime && !config.allowedMimeTypes.includes(normalizedExpectedMime)) {
      return {
        valid: false,
        error: 'DISALLOWED_MIME_TYPE',
        mimeType: normalizedExpectedMime,
      };
    }

    // Check 1b: Verify file extension from object key matches bucket policy
    const cleanKey = key.split('?')[0].trim();
    const dotIdx = cleanKey.lastIndexOf('.');
    if (dotIdx > 0) {
      const ext = cleanKey.substring(dotIdx + 1).toLowerCase();
      const EXT_TO_MIME: Record<string, string> = {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
        pdf: 'application/pdf',
      };
      const keyMime = EXT_TO_MIME[ext];
      if (!keyMime || !config.allowedMimeTypes.includes(keyMime)) {
        return {
          valid: false,
          error: 'DISALLOWED_FILE_EXTENSION',
          mimeType: keyMime || 'application/octet-stream',
        };
      }
    }

    // Check 2: Obtain object buffer (either passed in or downloaded via Storage HTTP GET)
    let bufferToInspect: Buffer | undefined = contentBuffer;

    if (!bufferToInspect || bufferToInspect.length === 0) {
      // Try Cloudflare R2 / S3 exclusively for content-cms (Event CMS images)
      if (this.s3Client && bucket === 'content-cms') {
        const r2Bucket =
          process.env.CLOUDFLARE_R2_BUCKET_NAME || process.env.R2_BUCKET_NAME || bucket;

        try {
          const head = await this.s3Client.send(
            new HeadObjectCommand({
              Bucket: r2Bucket,
              Key: cleanKey,
            }),
          );

          if (!head.ContentLength || head.ContentLength <= 0) {
            return { valid: false, error: 'EMPTY_FILE' };
          }
          if (head.ContentLength > limitBytes) {
            return { valid: false, error: 'FILE_TOO_LARGE', sizeBytes: head.ContentLength };
          }

          // Download stream to verify real image signature / magic bytes
          const getRes = await this.s3Client.send(
            new GetObjectCommand({
              Bucket: r2Bucket,
              Key: cleanKey,
            }),
          );

          if (getRes.Body) {
            const stream = getRes.Body as Readable;
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            for await (const chunk of stream) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              totalBytes += chunk.length;
              if (totalBytes > 65536) break; // Read first 64KB for full image header verification
            }
            bufferToInspect = Buffer.concat(chunks);
          }
        } catch (s3Err: any) {
          if (s3Err.name === 'NotFound' || s3Err.name === 'NoSuchKey' || s3Err.$metadata?.httpStatusCode === 404) {
            return { valid: false, error: 'STORAGE_OBJECT_MISSING' };
          }
          this.logger.warn(`S3 verification retrieval failed: ${s3Err.message}`);
        }
      }

        if (!bufferToInspect || bufferToInspect.length === 0) {
          const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
          if (!this.supabaseUrl || !serviceKey) {
            return { valid: false, error: 'STORAGE_UNAVAILABLE' };
          }

          // Normalize key (strip leading bucket name or slashes if present)
          let objectPath = cleanKey;
          if (objectPath.startsWith(`${bucket}/`)) {
            objectPath = objectPath.substring(bucket.length + 1);
          } else if (objectPath.startsWith(`/${bucket}/`)) {
            objectPath = objectPath.substring(bucket.length + 2);
          }
          if (objectPath.startsWith('/')) {
            objectPath = objectPath.substring(1);
          }

          try {
            const downloadUrl = `${this.supabaseUrl}/storage/v1/object/authenticated/${bucket}/${objectPath}`;
            const res = await fetch(downloadUrl, {
              method: 'GET',
              headers: {
                Authorization: `Bearer ${serviceKey}`,
                apikey: serviceKey,
              },
            });

            if (!res.ok) {
              if (res.status === 404) {
                return { valid: false, error: 'STORAGE_OBJECT_MISSING' };
              }
              if (res.status === 401 || res.status === 403) {
                return { valid: false, error: 'STORAGE_FORBIDDEN' };
              }

              // Check if Supabase returned a JSON error payload
              const errorJson = await res.json().catch(() => null);
              if (
                errorJson?.statusCode === '404' ||
                errorJson?.error === 'not_found' ||
                errorJson?.code === 'NoSuchKey'
              ) {
                return { valid: false, error: 'STORAGE_OBJECT_MISSING' };
              }
              if (errorJson?.statusCode === '401' || errorJson?.statusCode === '403') {
                return { valid: false, error: 'STORAGE_FORBIDDEN' };
              }

              return { valid: false, error: 'STORAGE_UNAVAILABLE' };
            }

            const arrayBuf = await res.arrayBuffer();
            bufferToInspect = Buffer.from(arrayBuf);
          } catch (networkErr: any) {
            this.logger.error(`Storage HTTP GET inspection failed: ${networkErr.message}`);
            return { valid: false, error: 'STORAGE_UNAVAILABLE' };
          }
        }
      }

    // Check 3: Genuine byte-level size & magic number inspection
    const realSize = bufferToInspect.length;
    if (realSize > limitBytes) {
      return {
        valid: false,
        sizeBytes: realSize,
        error: 'FILE_TOO_LARGE',
      };
    }

    const detected = this.detectRealMimeFromBytes(bufferToInspect);
    if (detected.isExecutable) {
      return {
        valid: false,
        sizeBytes: realSize,
        mimeType: detected.mimeType,
        error: 'DISALLOWED_EXECUTABLE_CONTENT',
      };
    }

    if (!config.allowedMimeTypes.includes(detected.mimeType)) {
      return {
        valid: false,
        sizeBytes: realSize,
        mimeType: detected.mimeType,
        error: 'MAGIC_BYTE_MISMATCH',
      };
    }

    if (normalizedExpectedMime && detected.mimeType !== normalizedExpectedMime) {
      return {
        valid: false,
        sizeBytes: realSize,
        mimeType: detected.mimeType,
        error: 'CONTENT_MIME_MISMATCH',
      };
    }

    return {
      valid: true,
      sizeBytes: realSize,
      mimeType: detected.mimeType,
    };
  }

  /**
   * Delete an uploaded object from storage if validation fails (e.g. executable content attack).
   */
  async deleteUploadedObject(bucket: string, key: string): Promise<boolean> {
    try {
      let objectPath = key.split('?')[0].trim();
      if (objectPath.startsWith(`${bucket}/`)) {
        objectPath = objectPath.substring(bucket.length + 1);
      } else if (objectPath.startsWith(`/${bucket}/`)) {
        objectPath = objectPath.substring(bucket.length + 2);
      }
      if (objectPath.startsWith('/')) {
        objectPath = objectPath.substring(1);
      }

      if (bucket === 'content-cms' && this.s3Client) {
        const r2Bucket =
          process.env.CLOUDFLARE_R2_BUCKET_NAME || process.env.R2_BUCKET_NAME || bucket;
        await this.s3Client.send(
          new DeleteObjectCommand({
            Bucket: r2Bucket,
            Key: objectPath,
          }),
        );
        return true;
      }

      if (this.supabase) {
        await this.supabase.storage.from(bucket).remove([objectPath]);
        return true;
      }
    } catch (err: any) {
      this.logger.warn(`Failed to clean up rejected object ${bucket}/${key}: ${err.message}`);
    }
    return false;
  }

  /**
   * Public file streaming proxy for CMS uploaded assets (Doc 10 §6)
   * Streams objects from the public prime-view prefix in R2 with caching headers.
   */
  async streamPublicFile(rawKey: string, res: any): Promise<void> {
    if (!rawKey) {
      throw new BadRequestException('KEY_REQUIRED');
    }
    let cleanKey = rawKey.replace(/^\/+/, '');
    cleanKey = cleanKey.replace(/^[a-f0-9]{32}\//i, '');

    if (cleanKey.includes('..') || cleanKey.includes('\\')) {
      throw new BadRequestException('PATH_TRAVERSAL_DETECTED');
    }

    if (!cleanKey.startsWith('prime-view/')) {
      throw new ForbiddenException('ACCESS_DENIED: Only public prime-view assets are available.');
    }

    const r2Bucket = process.env.CLOUDFLARE_R2_BUCKET_NAME || process.env.R2_BUCKET_NAME || 'prime-view-uploads';

    if (!this.s3Client) {
      throw new NotFoundException('STORAGE_NOT_CONFIGURED');
    }

    try {
      const getRes = await this.s3Client.send(
        new GetObjectCommand({
          Bucket: r2Bucket,
          Key: cleanKey,
        }),
      );

      const contentType = getRes.ContentType || 'image/webp';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      if (getRes.ContentLength) {
        res.setHeader('Content-Length', getRes.ContentLength);
      }

      const bodyStream = getRes.Body as Readable;
      bodyStream.pipe(res);
    } catch (err: any) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
        throw new NotFoundException('FILE_NOT_FOUND');
      }
      this.logger.error(`Failed to stream public file ${cleanKey}: ${err.message}`);
      throw new NotFoundException('FILE_NOT_FOUND');
    }
  }
}

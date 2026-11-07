import { Controller, Post, Get, Body, Query, Param, Res, UseGuards, ForbiddenException } from '@nestjs/common';
import { Response } from 'express';
import { StorageService } from './storage.service';
import { PresignedUrlDto } from './dto/presigned-url.dto';
import { SignedViewUrlDto } from './dto/signed-view-url.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Public } from '../auth/decorators/public.decorator';
import { CurrentSession } from '../common/decorators/current-session.decorator';

@Controller('storage')
export class StorageController {
  constructor(private readonly storageService: StorageService) {}

  @Get('file/*key')
  @Public()
  async getPublicFile(
    @Param('key') key: string | string[],
    @Res() res: Response,
  ) {
    const rawKey = Array.isArray(key) ? key.join('/') : (typeof key === 'string' ? key : '');
    await this.storageService.streamPublicFile(rawKey, res);
  }

  @Post('presigned-url')
  @UseGuards(JwtAuthGuard)
  async getPresignedUploadUrl(
    @Body() dto: PresignedUrlDto,
    @CurrentSession() session: any,
  ) {
    const result = await this.storageService.generatePresignedUploadUrl(dto, session);
    return result;
  }

  @Get('signed-view-url')
  @UseGuards(JwtAuthGuard)
  async getSignedViewUrl(
    @Query() query: SignedViewUrlDto,
    @CurrentSession() session: any,
  ) {
    const result = await this.storageService.generateSignedViewUrl(query, session);
    return result;
  }

  @Post('verify-upload')
  @UseGuards(JwtAuthGuard)
  async verifyUpload(
    @Body()
    body: {
      bucket: string;
      key: string;
      expectedMimeType?: string;
      maxSizeBytes?: number;
      fileContentBase64?: string;
      contentId?: string;
      purpose?: 'cover' | 'gallery';
    },
    @CurrentSession() session: any,
  ) {
    // Permission guard: content-cms verification is strictly restricted to administrators
    if (body.bucket === 'content-cms') {
      if (!session || (session.role !== 'super_admin' && session.role !== 'sub_admin')) {
        throw new ForbiddenException({
          error: 'FORBIDDEN_CONTENT_VERIFICATION',
          message: 'Content CMS upload verification is strictly restricted to administrators.',
        });
      }

      // Cryptographic binding: key must match the expected CMS key pattern
      if (!body.key || !body.key.startsWith('prime-view/')) {
        throw new ForbiddenException({
          error: 'INVALID_OBJECT_KEY_SCOPE',
          message: 'Verification is restricted to authorized prime-view/ content keys.',
        });
      }

      if (body.contentId) {
        const sanitizedId = body.contentId.replace(/[^a-zA-Z0-9_-]/g, '_');
        if (!body.key.includes(`/${sanitizedId}/`)) {
          throw new ForbiddenException({
            error: 'KEY_CONTENT_ID_MISMATCH',
            message: 'Uploaded key does not match the authorized content identifier.',
          });
        }
      }

      if (body.purpose) {
        if (!body.key.includes(`/${body.purpose}/`)) {
          throw new ForbiddenException({
            error: 'KEY_PURPOSE_MISMATCH',
            message: 'Uploaded key does not match the authorized upload purpose.',
          });
        }
      }
    }

    const buffer = body.fileContentBase64 ? Buffer.from(body.fileContentBase64, 'base64') : undefined;
    const result = await this.storageService.verifyUploadedObject(
      body.bucket,
      body.key,
      body.expectedMimeType,
      body.maxSizeBytes,
      buffer,
    );
    return { ok: result.valid, ...result };
  }
}

import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import { ContentService } from './content.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PermissionScopeGuard } from '../auth/guards/permission-scope.guard';
import { CurrentSession } from '../common/decorators/current-session.decorator';
import { CreateContentBlockDto } from './dto/create-content-block.dto';
import { SaveContentBlockDto } from './dto/save-content-block.dto';
import { Public } from '../auth/decorators/public.decorator';

@Controller('content')
@UseGuards(JwtAuthGuard, PermissionScopeGuard)
export class ContentController {
  constructor(private readonly contentService: ContentService) {}

  @Get()
  @Public()
  async getContentBlocks(
    @Query('section') section?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @CurrentSession() session?: any,
  ) {
    if (section && section !== 'plans' && section !== 'events') {
      throw new BadRequestException({
        error: 'INVALID_SECTION',
        message: 'Section must be either "plans" or "events".',
      });
    }

    if (page !== undefined && page !== null && String(page).trim() !== '') {
      const parsedPage = Number(page);
      if (!Number.isInteger(parsedPage) || parsedPage < 1 || parsedPage > 10000) {
        throw new BadRequestException({
          error: 'INVALID_PAGE',
          message: 'Page must be a valid positive integer between 1 and 10000.',
        });
      }
    }

    if (pageSize !== undefined && pageSize !== null && String(pageSize).trim() !== '') {
      const parsedPageSize = Number(pageSize);
      if (!Number.isInteger(parsedPageSize) || parsedPageSize < 1 || parsedPageSize > 100) {
        throw new BadRequestException({
          error: 'INVALID_PAGE_SIZE',
          message: 'Page size must be a valid positive integer between 1 and 100.',
        });
      }
    }

    return this.contentService.getContentBlocks(section as any, session, { page, pageSize });
  }


  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createContentBlock(
    @Body() dto: CreateContentBlockDto,
    @CurrentSession() session: any,
  ) {
    return this.contentService.createContentBlock(dto, session);
  }

  // --- Deprecated Lock acquisition no-ops (supports /content/:id/lock and /content/blocks/:id/lock) ---
  @Post(':id/lock')
  @HttpCode(HttpStatus.OK)
  async acquireContentLock(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.contentService.acquireContentLock(id, session);
  }

  @Post('blocks/:id/lock')
  @HttpCode(HttpStatus.OK)
  async acquireContentBlockLock(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.contentService.acquireContentLock(id, session);
  }

  // --- Deprecated Lock release no-ops (supports POST and DELETE) ---
  @Post(':id/release-lock')
  @HttpCode(HttpStatus.OK)
  async releaseContentLockPost(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.contentService.releaseContentLock(id, session);
  }

  @Post('blocks/:id/release-lock')
  @HttpCode(HttpStatus.OK)
  async releaseContentBlockLockPost(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.contentService.releaseContentLock(id, session);
  }

  @Delete(':id/lock')
  @HttpCode(HttpStatus.OK)
  async releaseContentLockDelete(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.contentService.releaseContentLock(id, session);
  }

  @Delete('blocks/:id/lock')
  @HttpCode(HttpStatus.OK)
  async releaseContentBlockLockDelete(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.contentService.releaseContentLock(id, session);
  }

  // --- Save block ---
  @Post(':id/save')
  @HttpCode(HttpStatus.OK)
  async saveContentBlock(
    @Param('id') id: string,
    @Body() dto: SaveContentBlockDto,
    @CurrentSession() session: any,
  ) {
    return this.contentService.saveContentBlock(id, dto, session);
  }

  @Post('blocks/:id/save')
  @HttpCode(HttpStatus.OK)
  async saveContentBlockWithBlocksPrefix(
    @Param('id') id: string,
    @Body() dto: SaveContentBlockDto,
    @CurrentSession() session: any,
  ) {
    return this.contentService.saveContentBlock(id, dto, session);
  }

  // --- Delete block ---
  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  async deleteContentBlock(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.contentService.deleteContentBlock(id, session);
  }

  @Delete('blocks/:id')
  @HttpCode(HttpStatus.OK)
  async deleteContentBlockWithBlocksPrefix(
    @Param('id') id: string,
    @CurrentSession() session: any,
  ) {
    return this.contentService.deleteContentBlock(id, session);
  }
}

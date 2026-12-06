import {
  BadRequestException, Body, Controller, DefaultValuePipe, Get, HttpCode, Param, ParseIntPipe,
  ParseUUIDPipe, Post, Query, UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsIP, IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';
import type { NextFunction, Request, Response } from 'express';
import { SupabaseAdminGuard } from '../common/guards/supabase-admin.guard';
import { ADMIN_KHUTBAH_STATUSES, AdminKhutbahStatus, KhutbahAdminService } from './khutbah-admin.service';
import { MAX_SEQUENCE } from './khutbah.config';

export function khutbahAdminNoStore(_request: Request, response: Response, next: NextFunction) {
  response.setHeader('Cache-Control', 'private, no-store');
  next();
}

class SearchKhutbahSessionsDto {
  @IsOptional() @IsIP() ipAddress?: string;
  @IsOptional() @IsString() @Matches(/^khb_[0-9a-f]{64}$/i) khutbaRefId?: string;
  @IsOptional() @IsUUID('4') sessionId?: string;
  @IsOptional() @IsIn(ADMIN_KHUTBAH_STATUSES) status?: AdminKhutbahStatus;
  @IsOptional() @IsString() @Length(1, 120) @Matches(/^[A-Za-z0-9_-]+$/) cursor?: string;
}

@Controller('admin/khutbah')
@UseGuards(SupabaseAdminGuard)
export class KhutbahAdminController {
  constructor(private readonly service: KhutbahAdminService) {}

  @Post('sessions/search')
  @HttpCode(200)
  search(@Body() filters: SearchKhutbahSessionsDto) {
    return this.service.search(filters);
  }

  @Get('sessions/:sessionId/transcript')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  transcript(
    @Param('sessionId', new ParseUUIDPipe({ version: '4' })) sessionId: string,
    @Query('afterSequence', new DefaultValuePipe(0), ParseIntPipe) afterSequence: number,
  ) {
    if (afterSequence < 0 || afterSequence > MAX_SEQUENCE) throw new BadRequestException('Invalid transcript cursor.');
    return this.service.transcript(sessionId, afterSequence);
  }
}

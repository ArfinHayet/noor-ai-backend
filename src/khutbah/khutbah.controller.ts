import {
  BadRequestException, Body, CanActivate, Controller, ExecutionContext, Get, HttpCode, HttpException,
  Injectable, Logger, Param, ParseUUIDPipe, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { clientIp, KhutbahHttpError, sessionHash } from './khutbah-access';
import { MAX_SEQUENCE } from './khutbah.config';
import { ChunkDto, CreateSessionDto, EndSessionDto, GapDto } from './khutbah.dto';
import { KhutbahService } from './khutbah.service';

const requestReceived = new WeakMap<Request, number>();
const uuid = new ParseUUIDPipe({ version: '4' });
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class KhutbahEnabledGuard implements CanActivate {
  constructor(private readonly service: KhutbahService) {}

  canActivate(): boolean {
    if (!this.service.config.enabled) throw new KhutbahHttpError('feature_unavailable', 404);
    return true;
  }
}

@Injectable()
export class KhutbahOwnerGuard implements CanActivate {
  constructor(private readonly service: KhutbahService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    requestReceived.set(request, performance.now());
    const id = request.params.sessionId;
    if (typeof id !== 'string' || !uuidPattern.test(id)) throw new KhutbahHttpError('session_not_found', 404);
    try {
      await this.service.owner(id, sessionHash(request));
      return true;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new KhutbahHttpError('session_storage_unavailable', 503);
    }
  }
}

@Controller('khutbah')
@UseGuards(KhutbahEnabledGuard)
export class KhutbahController {
  private readonly logger = new Logger(KhutbahController.name);

  constructor(private readonly service: KhutbahService) {}

  private async respond<T>(res: Response, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof KhutbahHttpError && error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
      if (error instanceof HttpException) throw error;
      this.logger.error({ category: 'khutbah', errorCategory: 'session_storage_unavailable' });
      throw new KhutbahHttpError('session_storage_unavailable', 503, 2);
    }
  }

  @Get('config')
  config() {
    return this.service.publicConfig();
  }

  @Post('sessions')
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  create(@Body() dto: CreateSessionDto, @Req() request: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(res, () => this.service.create(dto, sessionHash(request), clientIp(request)));
  }

  @Post('sessions/:sessionId/chunks')
  @HttpCode(200)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(KhutbahOwnerGuard)
  @UseInterceptors(FileInterceptor('audio'))
  async upload(
    @Param('sessionId', uuid) id: string,
    @UploadedFile() file: { buffer: Buffer; mimetype: string } | undefined,
    @Body() dto: ChunkDto,
    @Req() request: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!file) throw new BadRequestException('audio_required');
    const uploadMs = Math.round(performance.now() - (requestReceived.get(request) ?? performance.now()));
    const aborter = new AbortController();
    const disconnect = () => { if (!res.writableFinished) aborter.abort(); };
    res.once('close', disconnect);
    if (res.destroyed) disconnect();
    try {
      return await this.respond(res, () => this.service.upload(
        id, sessionHash(request), dto, file.buffer, file.mimetype, uploadMs, clientIp(request), aborter.signal,
      ));
    } finally {
      res.removeListener('close', disconnect);
    }
  }

  @Post('sessions/:sessionId/gaps')
  @HttpCode(200)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(KhutbahOwnerGuard)
  gap(@Param('sessionId', uuid) id: string, @Body() dto: GapDto, @Req() request: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(res, () => this.service.gap(id, sessionHash(request), dto, clientIp(request)));
  }

  @Get('sessions/:sessionId')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(KhutbahOwnerGuard)
  status(
    @Param('sessionId', uuid) id: string, @Query('afterSequence') cursor: string | undefined,
    @Req() request: Request, @Res({ passthrough: true }) res: Response,
  ) {
    if (cursor !== undefined && (!/^(0|[1-9][0-9]*)$/.test(cursor) || Number(cursor) > MAX_SEQUENCE)) {
      throw new BadRequestException('invalid_cursor');
    }
    return this.respond(res, () => this.service.status(id, sessionHash(request), cursor === undefined ? undefined : Number(cursor)));
  }

  @Post('sessions/:sessionId/end')
  @HttpCode(200)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(KhutbahOwnerGuard)
  end(@Param('sessionId', uuid) id: string, @Body() dto: EndSessionDto, @Req() request: Request, @Res({ passthrough: true }) res: Response) {
    return this.respond(res, () => this.service.end(id, sessionHash(request), dto.mode));
  }
}

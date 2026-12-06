import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MulterModule } from '@nestjs/platform-express';
import { Request, Response, NextFunction } from 'express';
import { SupabaseAdminGuard } from '../common/guards/supabase-admin.guard';
import { GeminiModule } from '../gemini/gemini.module';
import { KhutbahAdminController, khutbahAdminNoStore } from './khutbah-admin.controller';
import { KhutbahAdminService } from './khutbah-admin.service';
import { KhutbahConfig } from './khutbah.config';
import { KhutbahController, KhutbahEnabledGuard, KhutbahOwnerGuard } from './khutbah.controller';
import { KhutbahService } from './khutbah.service';

@Module({
  imports: [
    GeminiModule,
    MulterModule.registerAsync({
      inject: [ConfigService],
      useFactory: (provider: ConfigService) => ({
        limits: {
          fileSize: provider.getOrThrow<KhutbahConfig>('khutbah').maxWavBytes + 1,
          files: 1, fields: 6, fieldSize: 32, parts: 8,
        },
      }),
    }),
  ],
  controllers: [KhutbahController, KhutbahAdminController],
  providers: [KhutbahService, KhutbahEnabledGuard, KhutbahOwnerGuard, KhutbahAdminService, SupabaseAdminGuard],
})
export class KhutbahModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply((_request: Request, response: Response, next: NextFunction) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Access-Control-Expose-Headers', 'Retry-After');
      next();
    }).forRoutes(KhutbahController);
    consumer.apply(khutbahAdminNoStore).forRoutes(KhutbahAdminController);
  }
}

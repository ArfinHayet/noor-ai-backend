import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MulterModule } from '@nestjs/platform-express';
import { Request, Response, NextFunction } from 'express';
import { GeminiModule } from '../gemini/gemini.module';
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
  controllers: [KhutbahController],
  providers: [KhutbahService, KhutbahEnabledGuard, KhutbahOwnerGuard],
})
export class KhutbahModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply((_request: Request, response: Response, next: NextFunction) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Access-Control-Expose-Headers', 'Retry-After');
      next();
    }).forRoutes(KhutbahController);
  }
}

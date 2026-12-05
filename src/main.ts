import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  app.set('trust proxy', 1);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new ResponseInterceptor());
  app.setGlobalPrefix('api/v1');
  app.enableCors({ origin: '*' });

  const port = process.env.PORT ?? 3000;
  const bindHost = process.env.BIND_HOST;
  if (bindHost) {
    await app.listen(port, bindHost);
  } else {
    await app.listen(port);
  }
  console.log(`🕌 Islamic Chatbot API running on port ${port}`);
}
bootstrap();

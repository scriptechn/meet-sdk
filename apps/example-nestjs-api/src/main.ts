import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { LocalStorageService } from './storage.service.js';
import { configureStaticWebUi } from './web-static.js';

async function bootstrap(): Promise<void> {
  const isProd = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT ?? '3001');
  const host = process.env.HOST ?? (isProd ? '0.0.0.0' : '127.0.0.1');

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  app.set('trust proxy', 1);

  const defaultOrigins = isProd
    ? [process.env.PUBLIC_API_URL?.trim()].filter((v): v is string => Boolean(v))
    : ['http://localhost:5173', 'http://127.0.0.1:5173'];

  const allowedOrigins =
    process.env.CORS_ALLOWED_ORIGINS?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) ?? defaultOrigins;

  app.enableCors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : false,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  const webDistDir = configureStaticWebUi(app);
  app.enableShutdownHooks();

  await app.listen(port, host);

  const server = app.getHttpServer();
  const addr = server.address() as AddressInfo | null;
  const boundPort = addr?.port ?? port;
  const publicUrl = process.env.PUBLIC_API_URL || `http://${host}:${boundPort}`;

  const storageService = app.get(LocalStorageService);
  storageService.setBaseUrl(publicUrl);

  const mediaMode = process.env.MEDIA_MODE === 'remote' ? 'remote' : 'embedded';
  console.log('');
  console.log('PulseCare Telemedicine API (@scriptechn/meet-nestjs)');
  if (webDistDir) {
    console.log(`  Web UI:      ${publicUrl}/ (${webDistDir})`);
  }
  console.log(`  HTTP API:    ${publicUrl}/api`);
  console.log(`  Meet WS:     ${publicUrl.replace(/^http/, 'ws')}/meet-ws`);
  console.log(`  Media Mode:  ${mediaMode}`);
  console.log(`  Storage:     ${storageService.mode}`);
  console.log('');
}

void bootstrap();

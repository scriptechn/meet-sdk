import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { LocalStorageService } from './storage.service.js';

async function bootstrap(): Promise<void> {
  const port = Number(process.env.PORT ?? '3001');
  const host = process.env.HOST ?? '127.0.0.1';

  const app = await NestFactory.create(AppModule, { rawBody: true });
  const allowedOrigins = (
    process.env.CORS_ALLOWED_ORIGINS?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) ?? ['http://localhost:5173', 'http://127.0.0.1:5173']
  );
  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });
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
  console.log(`  HTTP API:    ${publicUrl}/api`);
  console.log(`  Meet WS:     ${publicUrl.replace(/^http/, 'ws')}/meet-ws`);
  console.log(`  Media Mode:  ${mediaMode}`);
  console.log(`  Storage:     ${storageService.mode}`);
  console.log('');
}

void bootstrap();

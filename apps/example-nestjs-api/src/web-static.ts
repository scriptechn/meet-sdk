import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';

interface ExpressResponseLike extends ServerResponse {
  sendFile(filePath: string, callback?: (err?: Error) => void): void;
}

/**
 * Resolves the built Telemedicine Web UI (`apps/example-web/dist`) directory:
 * - Set `SERVE_WEB_DIST_DIR=false` or `0` to explicitly disable static UI serving.
 * - Set `SERVE_WEB_DIST_DIR=/path/to/dist` to serve a specific directory.
 * - Otherwise auto-detects `../example-web/dist` relative to `apps/example-nestjs-api`.
 */
export function resolveWebDistDir(override?: string): string | null {
  const configured = (override ?? process.env.SERVE_WEB_DIST_DIR)?.trim();
  if (configured === 'false' || configured === '0') {
    return null;
  }

  const candidates = configured
    ? [path.resolve(configured)]
    : [
        path.resolve(import.meta.dirname, '../../example-web/dist'),
        path.resolve(process.cwd(), '../example-web/dist'),
        path.resolve(process.cwd(), 'apps/example-web/dist'),
      ];

  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }

  return null;
}

function isExcludedFromSpaFallback(urlPath: string): boolean {
  return (
    urlPath === '/api' ||
    urlPath.startsWith('/api/') ||
    urlPath === '/meet-ws' ||
    urlPath.startsWith('/meet-ws/') ||
    urlPath.startsWith('/assets/')
  );
}

/**
 * Mounts static asset serving (`/assets/*`, `/index.html`) and SPA client-side route fallback
 * directly onto NestJS's Express adapter so a single production API container serves the
 * Web UI, REST API (`/api/*`), and WebSocket signaling (`/meet-ws`) behind one domain.
 */
export function configureStaticWebUi(
  app: NestExpressApplication,
  distDirOverride?: string,
): string | null {
  const distDir = resolveWebDistDir(distDirOverride);
  if (!distDir) {
    return null;
  }

  const indexHtmlPath = path.join(distDir, 'index.html');
  const assetsSegment = `${path.sep}assets${path.sep}`;

  app.useStaticAssets(distDir, {
    index: 'index.html',
    fallthrough: true,
    setHeaders: (res: ServerResponse, filePath: string) => {
      if (filePath.endsWith(`${path.sep}index.html`) || filePath === indexHtmlPath) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (filePath.includes(assetsSegment)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  });

  app.use(
    (
      req: IncomingMessage,
      res: ExpressResponseLike,
      next: (err?: unknown) => void,
    ) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }

      if (typeof req.headers.upgrade === 'string' && req.headers.upgrade.toLowerCase() === 'websocket') {
        next();
        return;
      }

      const rawUrl = req.url ?? '/';
      const queryIndex = rawUrl.indexOf('?');
      const urlPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;

      if (isExcludedFromSpaFallback(urlPath)) {
        next();
        return;
      }

      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexHtmlPath, (err) => {
        if (err) {
          next(err);
        }
      });
    },
  );

  return distDir;
}

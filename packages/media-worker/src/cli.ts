#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseVideoCodecNames } from './codecs.js';
import { startMediaWorker } from './worker-node.js';
import type { MediaWorkerLogger, MediaWorkerNode } from './types.js';

function createSafeLogger(): MediaWorkerLogger {
  const write = (level: string, message: string, meta?: Record<string, unknown>) => {
    const entry = {
      ts: new Date().toISOString(),
      level,
      service: 'meet-media-worker',
      message,
      ...(meta ? { meta } : {}),
    };
    const line = JSON.stringify(entry);
    if (level === 'error' || level === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  };
  return {
    debug: (m, meta) => write('debug', m, meta),
    info: (m, meta) => write('info', m, meta),
    warn: (m, meta) => write('warn', m, meta),
    error: (m, meta) => write('error', m, meta),
  };
}

function parseOptionalInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Bootstraps a standalone media worker node from environment variables with graceful
 * SIGTERM/SIGINT draining.
 *
 * Security invariant: NEVER logs `REDIS_URL` or raw config/env objects.
 */
export async function runMediaWorkerCli(
  env: Record<string, string | undefined> = process.env,
): Promise<MediaWorkerNode> {
  const logger = createSafeLogger();
  const redisUrl = env.REDIS_URL?.trim();
  if (!redisUrl) {
    throw new Error('REDIS_URL environment variable is required');
  }

  const announcedIp = env.ANNOUNCED_IP?.trim() || '127.0.0.1';
  const listenIp = env.LISTEN_IP?.trim() || '0.0.0.0';
  const rtcMinPort = parseOptionalInt(env.RTC_MIN_PORT, 40000);
  const rtcMaxPort = parseOptionalInt(env.RTC_MAX_PORT, 49999);
  const region = env.REGION?.trim() || 'default';
  const numWorkers = env.NUM_WORKERS ? parseOptionalInt(env.NUM_WORKERS, 1) : undefined;
  const nodeId = env.NODE_ID?.trim() || undefined;
  const drainTimeoutMs = parseOptionalInt(env.DRAIN_TIMEOUT_MS, 300_000);
  const rawVideoCodecs = env.MEDIA_VIDEO_CODECS?.trim();
  const videoCodecs = rawVideoCodecs ? parseVideoCodecNames(rawVideoCodecs) : undefined;

  const node = await startMediaWorker({
    redisUrl,
    nodeId,
    region,
    listenIp,
    announcedIp,
    rtcMinPort,
    rtcMaxPort,
    numWorkers,
    ...(videoCodecs ? { videoCodecs } : {}),
    logger,
  });

  let shuttingDown = false;
  const handleSignal = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Received shutdown signal; beginning graceful drain', {
      signal,
      nodeId: node.nodeId,
      activeRouters: node.getStats().routers,
    });

    void (async () => {
      try {
        await node.drain();
        const drainedCleanly = await node.waitForDrain(drainTimeoutMs);
        logger.info('Media worker drain phase finished', {
          nodeId: node.nodeId,
          drainedCleanly,
          remainingRouters: node.getStats().routers,
        });
      } finally {
        await node.close();
        process.exit(0);
      }
    })();
  };

  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));

  return node;
}

function isDirectCliExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isDirectCliExecution()) {
  runMediaWorkerCli().catch((err) => {
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        service: 'meet-media-worker',
        message: err instanceof Error ? err.message : String(err),
      })}\n`,
    );
    process.exit(1);
  });
}

import * as mediasoup from 'mediasoup';
import type { MediasoupEngineFactory, WorkerLike } from './types.js';

/**
 * Production mediasoup factory backed by real `mediasoup.createWorker` C++ worker processes.
 * Zero global singletons — every call creates an owned worker instance.
 */
export function createMediasoupEngineFactory(): MediasoupEngineFactory {
  return {
    async createWorker(options): Promise<WorkerLike> {
      const worker = await mediasoup.createWorker({
        logLevel: options.logLevel,
        logTags: options.logTags,
        rtcMinPort: options.rtcMinPort,
        rtcMaxPort: options.rtcMaxPort,
      });
      return worker as unknown as WorkerLike;
    },
  };
}

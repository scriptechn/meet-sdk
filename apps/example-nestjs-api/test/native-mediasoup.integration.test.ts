import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  VIDEO_ORIENTATION_HEADER_EXTENSION_URI,
  createEmbeddedMediaDriver,
  createMediasoupEngineFactory,
} from '@scriptechn/meet-media-worker';

function resolveNativeMediasoupWorkerBin(): string | null {
  const envBin = process.env.MEDIASOUP_WORKER_BIN?.trim();
  if (envBin && existsSync(envBin)) {
    return envBin;
  }

  try {
    const req = createRequire(import.meta.url);
    const mediaWorkerEntry = req.resolve('@scriptechn/meet-media-worker');
    const ms = createRequire(mediaWorkerEntry)('mediasoup') as { workerBin?: string };
    if (typeof ms.workerBin === 'string' && existsSync(ms.workerBin)) {
      return ms.workerBin;
    }
  } catch {
    // mediasoup binary not available in this environment
  }

  return null;
}

const NATIVE_WORKER_BIN = resolveNativeMediasoupWorkerBin();

describe.skipIf(!NATIVE_WORKER_BIN)(
  'Real Native C++ mediasoup-worker Smoke Test',
  () => {
    test('boots real C++ Worker + WebRtcServer + Router, preserves urn:3gpp:video-orientation, runs WebRtcTransport + restartIce + PlainTransport, and closes leak-free', async () => {
      const driver = createEmbeddedMediaDriver({
        nodeId: `native-smoke-${Date.now()}`,
        region: 'local-native-test',
        listenIp: '127.0.0.1',
        announcedIp: '127.0.0.1',
        rtcMinPort: 45000,
        rtcMaxPort: 45100,
        numWorkers: 1,
        useWebRtcServer: true,
        logLevel: 'warn',
        engineFactory: createMediasoupEngineFactory(),
      });

      try {
        // 1. Create a real C++ mediasoup Worker + WebRtcServer + Router
        const router = await driver.createRouter({ roomId: 'native-smoke-visit-1' });
        expect(router.nodeId).toBe(driver.getNodeId());
        expect(router.routerId).toBeTruthy();

        const caps = router.rtpCapabilities as {
          codecs?: Array<{ mimeType?: string }>;
          headerExtensions?: Array<{ uri?: string; kind?: string }>;
        };
        expect(Array.isArray(caps.codecs)).toBe(true);
        expect(caps.codecs?.some((c) => c.mimeType?.toLowerCase() === 'audio/opus')).toBe(true);
        expect(Array.isArray(caps.headerExtensions)).toBe(true);

        // Critical invariant: urn:3gpp:video-orientation MUST be preserved in real router capabilities
        expect(
          caps.headerExtensions?.some(
            (ext) => ext.uri === VIDEO_ORIENTATION_HEADER_EXTENSION_URI,
          ),
        ).toBe(true);

        const capabilitiesCopy = await driver.getRouterRtpCapabilities({
          nodeId: router.nodeId,
          routerId: router.routerId,
        });
        const copyHeaderExts = capabilitiesCopy.headerExtensions as
          | Array<{ uri?: string }>
          | undefined;
        expect(
          copyHeaderExts?.some((ext) => ext.uri === VIDEO_ORIENTATION_HEADER_EXTENSION_URI),
        ).toBe(true);

        // 2. Create a real WebRtcTransport backed by WebRtcServer
        const webRtcTransport = await driver.createWebRtcTransport({
          nodeId: router.nodeId,
          routerId: router.routerId,
          peerId: 'peer-native-smoke',
          direction: 'send',
        });
        expect(webRtcTransport.id).toBeTruthy();
        expect(Array.isArray(webRtcTransport.iceCandidates)).toBe(true);
        expect(webRtcTransport.iceCandidates.length).toBeGreaterThan(0);

        const initialUfrag = webRtcTransport.iceParameters.usernameFragment;
        expect(typeof initialUfrag).toBe('string');
        expect(String(initialUfrag).length).toBeGreaterThan(0);

        // 3. Real ICE restart produces fresh ICE credentials from C++ mediasoup-worker
        const restartedIce = await driver.restartIce({
          nodeId: router.nodeId,
          transportId: webRtcTransport.id,
        });
        expect(typeof restartedIce.usernameFragment).toBe('string');
        expect(restartedIce.usernameFragment).not.toBe(initialUfrag);

        // 4. Create a real PlainTransport (recording egress path)
        const plainTransport = await driver.createPlainTransport({
          nodeId: router.nodeId,
          routerId: router.routerId,
          rtcpMux: false,
          comedia: false,
          enableSrtp: false,
        });
        expect(plainTransport.id).toBeTruthy();
        expect(plainTransport.ip).toBeTruthy();
        expect(plainTransport.port).toBeGreaterThan(0);
        expect(plainTransport.rtcpPort).toBeGreaterThan(0);

        const activeStats = driver.getStats();
        expect(activeStats.workers).toBe(1);
        expect(activeStats.routers).toBe(1);
        expect(activeStats.transports).toBe(2);
      } finally {
        await driver.close();
      }

      // 5. Verify zero leaked routers, transports, or event listeners after close()
      expect(driver.getStats()).toMatchObject({
        routers: 0,
        transports: 0,
        activeListeners: 0,
      });
    });
  },
);

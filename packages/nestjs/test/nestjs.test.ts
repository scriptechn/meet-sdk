import 'reflect-metadata';
import { describe, expect, test } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Inject, Injectable, Module, type RequestMethod } from '@nestjs/common';
import { AbstractHttpAdapter, NestFactory } from '@nestjs/core';
import {
  ALL_PERMISSIONS,
  type CreatedConsumerInfo,
  type CreatedTransportInfo,
  type MediaNodeHeartbeat,
  type MediaPlaneDriver,
  type PlainTransportInfo,
  type RoomStateSnapshot,
  type WireResponseFrame,
} from '@scriptechn/meet-protocol';
import {
  InjectMeetingServer,
  MEETING_SERVER,
  MeetingModule,
  MeetingServer,
  type AuthorizeJoinContext,
  type AuthorizeJoinResult,
  type MeetingAuthProvider,
  type MeetingModuleOptions,
  type MeetingOptionsFactory,
} from '../src/index.js';

/**
 * Minimal Node `http.Server` NestJS adapter so tests exercise the real NestJS
 * `NestApplication`, `HttpAdapterHost`, `OnApplicationBootstrap`, and `OnModuleDestroy`
 * without requiring Express or Fastify.
 */
class MinimalNodeHttpAdapter extends AbstractHttpAdapter<
  http.Server,
  http.IncomingMessage,
  http.ServerResponse
> {
  constructor() {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    super(server);
    this.setHttpServer(server);
  }

  override listen(port: string | number, callback?: () => void): void;
  override listen(port: string | number, hostname: string, callback?: () => void): void;
  override listen(
    port: string | number,
    hostnameOrCb?: string | (() => void),
    cb?: () => void,
  ): void {
    const server = this.getHttpServer();
    if (typeof hostnameOrCb === 'function') {
      server.listen(Number(port), '127.0.0.1', hostnameOrCb);
    } else if (typeof hostnameOrCb === 'string') {
      server.listen(Number(port), hostnameOrCb, cb);
    } else {
      server.listen(Number(port), '127.0.0.1', cb);
    }
  }

  override close(): Promise<void> {
    const server = this.getHttpServer();
    if (!server.listening) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  override initHttpServer(): void {}
  override useStaticAssets(): void {}
  override setViewEngine(): void {}
  override getRequestHostname(req: http.IncomingMessage): string {
    return req.headers.host ?? 'localhost';
  }
  override getRequestMethod(req: http.IncomingMessage): string {
    return req.method ?? 'GET';
  }
  override getRequestUrl(req: http.IncomingMessage): string {
    return req.url ?? '/';
  }
  override status(res: http.ServerResponse, statusCode: number): http.ServerResponse {
    res.statusCode = statusCode;
    return res;
  }
  override reply(res: http.ServerResponse, body: unknown, statusCode?: number): void {
    if (statusCode) res.statusCode = statusCode;
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  }
  override end(res: http.ServerResponse, message?: string): void {
    res.end(message);
  }
  override render(): void {}
  override redirect(): void {}
  override setErrorHandler(): void {}
  override setNotFoundHandler(): void {}
  override isHeadersSent(res: http.ServerResponse): boolean {
    return res.headersSent;
  }
  override getHeader(res: http.ServerResponse, name: string): unknown {
    return res.getHeader(name);
  }
  override setHeader(res: http.ServerResponse, name: string, value: string): http.ServerResponse {
    res.setHeader(name, value);
    return res;
  }
  override appendHeader(res: http.ServerResponse, name: string, value: string): http.ServerResponse {
    res.appendHeader(name, value);
    return res;
  }
  override registerParserMiddleware(): void {}
  override enableCors(): void {}
  override createMiddlewareFactory(_requestMethod: RequestMethod) {
    return (_path: string, _callback: Function) => {};
  }
  override getType(): string {
    return 'node-http';
  }
  override applyVersionFilter() {
    return (_req: http.IncomingMessage, _res: http.ServerResponse, next: () => void) => {
      next();
      return () => {};
    };
  }
}

class StubMediaDriver implements MediaPlaneDriver {
  readonly mode = 'embedded' as const;
  private seq = 0;

  async listHealthyNodes(): Promise<MediaNodeHeartbeat[]> {
    return [];
  }
  async createRouter(): Promise<{
    nodeId: string;
    routerId: string;
    rtpCapabilities: Record<string, unknown>;
  }> {
    return {
      nodeId: 'nest-node-1',
      routerId: `router_${++this.seq}`,
      rtpCapabilities: { codecs: [] },
    };
  }
  async closeRouter(): Promise<void> {}
  async getRouterRtpCapabilities(): Promise<Record<string, unknown>> {
    return { codecs: [] };
  }
  async createWebRtcTransport(): Promise<CreatedTransportInfo> {
    return {
      id: `tr_${++this.seq}`,
      iceParameters: {},
      iceCandidates: [],
      dtlsParameters: {},
    };
  }
  async connectWebRtcTransport(): Promise<void> {}
  async restartIce(): Promise<Record<string, unknown>> {
    return {};
  }
  async closeTransport(): Promise<void> {}
  async produce(): Promise<{ producerId: string }> {
    return { producerId: `prod_${++this.seq}` };
  }
  async closeProducer(): Promise<void> {}
  async pauseProducer(): Promise<void> {}
  async resumeProducer(): Promise<void> {}
  async consume(params: { producerId: string }): Promise<CreatedConsumerInfo> {
    return {
      id: `cons_${++this.seq}`,
      producerId: params.producerId,
      kind: 'audio',
      rtpParameters: {},
      type: 'simple',
      producerPaused: false,
    };
  }
  async closeConsumer(): Promise<void> {}
  async pauseConsumer(): Promise<void> {}
  async resumeConsumer(): Promise<void> {}
  async setConsumerPreferredLayers(): Promise<void> {}
  async setConsumerPriority(): Promise<void> {}
  async requestConsumerKeyFrame(): Promise<void> {}
  async createPlainTransport(): Promise<PlainTransportInfo> {
    return { id: `plain_${++this.seq}`, ip: '127.0.0.1', port: 40000 };
  }
  async connectPlainTransport(): Promise<void> {}
  async pipeProducerToRouter(): Promise<{ pipedProducerId: string }> {
    return { pipedProducerId: `piped_${++this.seq}` };
  }
  async close(): Promise<void> {}
}

async function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error(`WebSocket failed to connect to ${url}`)), {
      once: true,
    });
  });
}

async function wsRpc<T>(ws: WebSocket, action: string, data: unknown = {}): Promise<T> {
  const id = `req_${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`RPC timeout for ${action}`));
    }, 5000);

    const onMessage = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as WireResponseFrame;
      if (frame.type === 'res' && frame.id === id) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMessage);
        if (!frame.ok) {
          reject(new Error(frame.error?.code ?? 'RPC_ERROR'));
        } else {
          resolve(frame.data as T);
        }
      }
    };

    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ type: 'req', id, action, data }));
  });
}

describe('MeetingModule (@scriptechn/meet-nestjs)', () => {
  test('forRoot injects MeetingServer via @InjectMeetingServer, auto-attaches /meet-ws, handles live join, and closes cleanly', async () => {
    @Injectable()
    class TelehealthConsumerService {
      constructor(@InjectMeetingServer() readonly meetingServer: MeetingServer) {}
    }

    @Module({
      imports: [
        MeetingModule.forRoot({
          global: true,
          path: '/meet-ws',
          media: new StubMediaDriver(),
          auth: {
            async authorizeJoin(ctx) {
              if (ctx.token === 'nest-valid-token') {
                return {
                  participantId: 'doc-nest-1',
                  displayName: 'Dr. Nest',
                  role: 'doctor',
                  permissions: [...ALL_PERMISSIONS],
                };
              }
              return { denied: true, reason: 'Bad token' };
            },
          },
          ice: {
            async getIceServers() {
              return [{ urls: 'stun:stun.nest.local:3478' }];
            },
          },
        }),
      ],
      providers: [TelehealthConsumerService],
    })
    class AppModule {}

    const adapter = new MinimalNodeHttpAdapter();
    const app = await NestFactory.create(AppModule, adapter, { logger: false });
    await app.listen(0);

    const consumer = app.get(TelehealthConsumerService);
    const serverByToken = app.get<MeetingServer>(MEETING_SERVER);
    expect(consumer.meetingServer).toBeInstanceOf(MeetingServer);
    expect(consumer.meetingServer).toBe(serverByToken);

    const { port } = adapter.getHttpServer().address() as AddressInfo;
    const ws = await openWs(`ws://127.0.0.1:${port}/meet-ws`);

    const snapshot = await wsRpc<RoomStateSnapshot>(ws, 'session.join', {
      roomId: 'nest-room-1',
      token: 'nest-valid-token',
    });
    expect(snapshot.roomId).toBe('nest-room-1');
    expect(snapshot.status).toBe('joined');
    expect(snapshot.me.displayName).toBe('Dr. Nest');
    expect(snapshot.iceServers[0]?.urls).toBe('stun:stun.nest.local:3478');

    const closeEventPromise = new Promise<number>((resolve) => {
      ws.addEventListener('close', (ev) => resolve(ev.code), { once: true });
    });

    // app.close() invokes OnModuleDestroy -> meetingServer.close() -> disconnects WS cleanly
    await app.close();
    const closeCode = await closeEventPromise;
    expect(closeCode).toBe(1001);
  });

  test('forRootAsync with useFactory injects NestJS providers and attaches custom WS path', async () => {
    @Injectable()
    class HostAuthService implements MeetingAuthProvider {
      async authorizeJoin(ctx: AuthorizeJoinContext): Promise<AuthorizeJoinResult> {
        if (ctx.token === 'async-token') {
          return {
            participantId: 'user-async-1',
            displayName: 'Async Clinician',
            permissions: ['media:audio', 'chat:send'],
          };
        }
        return { denied: true, reason: 'Unauthorized' };
      }
    }

    @Module({
      providers: [HostAuthService],
      exports: [HostAuthService],
    })
    class HostAuthModule {}

    @Injectable()
    class FeatureService {
      constructor(@InjectMeetingServer() readonly server: MeetingServer) {}
    }

    @Module({
      imports: [
        HostAuthModule,
        MeetingModule.forRootAsync({
          imports: [HostAuthModule],
          inject: [HostAuthService],
          useFactory: async (authService: HostAuthService): Promise<MeetingModuleOptions> => ({
            path: '/custom-meet-ws',
            media: new StubMediaDriver(),
            auth: authService,
            ice: {
              async getIceServers() {
                return [{ urls: 'stun:stun.async.local:3478' }];
              },
            },
          }),
        }),
      ],
      providers: [FeatureService],
    })
    class AsyncFactoryAppModule {}

    const adapter = new MinimalNodeHttpAdapter();
    const app = await NestFactory.create(AsyncFactoryAppModule, adapter, { logger: false });
    await app.listen(0);

    const feature = app.get(FeatureService);
    expect(feature.server).toBeInstanceOf(MeetingServer);

    const { port } = adapter.getHttpServer().address() as AddressInfo;
    const ws = await openWs(`ws://127.0.0.1:${port}/custom-meet-ws`);
    const snapshot = await wsRpc<RoomStateSnapshot>(ws, 'session.join', {
      roomId: 'async-room-1',
      token: 'async-token',
    });

    expect(snapshot.roomId).toBe('async-room-1');
    expect(snapshot.me.displayName).toBe('Async Clinician');

    ws.close();
    await app.close();
  });

  test('forRootAsync supports useClass and useExisting with MeetingOptionsFactory and autoAttach: false', async () => {
    @Injectable()
    class CustomMeetingOptionsFactory implements MeetingOptionsFactory {
      createMeetingOptions(): MeetingModuleOptions {
        return {
          autoAttach: false,
          podId: 'nest-factory-pod',
          media: new StubMediaDriver(),
          auth: {
            async authorizeJoin() {
              return { denied: true, reason: 'unused' };
            },
          },
          ice: {
            async getIceServers() {
              return [];
            },
          },
        };
      }
    }

    @Module({
      imports: [
        MeetingModule.forRootAsync({
          useClass: CustomMeetingOptionsFactory,
        }),
      ],
    })
    class UseClassAppModule {}

    const ctx1 = await NestFactory.createApplicationContext(UseClassAppModule, { logger: false });
    const server1 = ctx1.get<MeetingServer>(MEETING_SERVER);
    expect(server1).toBeInstanceOf(MeetingServer);
    expect(server1.podId).toBe('nest-factory-pod');
    await ctx1.close();

    // Test useExisting
    @Module({
      providers: [CustomMeetingOptionsFactory],
      exports: [CustomMeetingOptionsFactory],
    })
    class ConfigProviderModule {}

    @Injectable()
    class ConsumerUsingInject {
      constructor(@Inject(MEETING_SERVER) readonly server: MeetingServer) {}
    }

    @Module({
      imports: [
        ConfigProviderModule,
        MeetingModule.forRootAsync({
          imports: [ConfigProviderModule],
          useExisting: CustomMeetingOptionsFactory,
        }),
      ],
      providers: [ConsumerUsingInject],
    })
    class UseExistingAppModule {}

    const ctx2 = await NestFactory.createApplicationContext(UseExistingAppModule, {
      logger: false,
    });
    const consumer2 = ctx2.get(ConsumerUsingInject);
    expect(consumer2.server).toBeInstanceOf(MeetingServer);
    expect(consumer2.server.podId).toBe('nest-factory-pod');
    await ctx2.close();
  });
});

import {
  Inject,
  Module,
  Optional,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type Provider,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Server as HttpServer } from 'node:http';
import { MeetingServer } from '@scriptechn/meet-server';
import type {
  MeetingModuleAsyncOptions,
  MeetingModuleOptions,
  MeetingOptionsFactory,
} from './interfaces.js';
import { MEETING_MODULE_OPTIONS, MEETING_SERVER } from './tokens.js';

@Module({})
export class MeetingModule implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    @Inject(MEETING_SERVER) private readonly meetingServer: MeetingServer,
    @Inject(MEETING_MODULE_OPTIONS) private readonly options: MeetingModuleOptions,
    @Optional() @Inject(HttpAdapterHost) private readonly httpAdapterHost?: HttpAdapterHost,
  ) {}

  static forRoot(options: MeetingModuleOptions): DynamicModule {
    const optionsProvider: Provider = {
      provide: MEETING_MODULE_OPTIONS,
      useValue: options,
    };

    const serverProvider: Provider = {
      provide: MEETING_SERVER,
      useFactory: (opts: MeetingModuleOptions) => new MeetingServer(opts),
      inject: [MEETING_MODULE_OPTIONS],
    };

    return {
      module: MeetingModule,
      global: options.global ?? false,
      providers: [optionsProvider, serverProvider],
      exports: [MEETING_SERVER, MEETING_MODULE_OPTIONS],
    };
  }

  static forRootAsync(options: MeetingModuleAsyncOptions): DynamicModule {
    const asyncProviders = this.createAsyncOptionsProviders(options);

    const serverProvider: Provider = {
      provide: MEETING_SERVER,
      useFactory: (opts: MeetingModuleOptions) => new MeetingServer(opts),
      inject: [MEETING_MODULE_OPTIONS],
    };

    return {
      module: MeetingModule,
      global: options.global ?? false,
      imports: options.imports ?? [],
      providers: [...asyncProviders, serverProvider],
      exports: [MEETING_SERVER, MEETING_MODULE_OPTIONS],
    };
  }

  private static createAsyncOptionsProviders(options: MeetingModuleAsyncOptions): Provider[] {
    if (options.useFactory) {
      return [
        {
          provide: MEETING_MODULE_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject ?? [],
        },
      ];
    }

    if (options.useExisting) {
      return [
        {
          provide: MEETING_MODULE_OPTIONS,
          useFactory: async (factory: MeetingOptionsFactory) =>
            factory.createMeetingOptions(),
          inject: [options.useExisting],
        },
      ];
    }

    if (options.useClass) {
      return [
        {
          provide: options.useClass,
          useClass: options.useClass,
        },
        {
          provide: MEETING_MODULE_OPTIONS,
          useFactory: async (factory: MeetingOptionsFactory) =>
            factory.createMeetingOptions(),
          inject: [options.useClass],
        },
      ];
    }

    throw new Error(
      'MeetingModule.forRootAsync requires one of useFactory, useClass, or useExisting',
    );
  }

  onApplicationBootstrap(): void {
    if (this.options.autoAttach === false) {
      return;
    }

    const httpServer = this.httpAdapterHost?.httpAdapter?.getHttpServer?.() as
      | HttpServer
      | undefined;

    if (httpServer && typeof httpServer.on === 'function') {
      this.meetingServer.attach(httpServer, {
        path: this.options.path ?? '/meet-ws',
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.meetingServer.close();
  }
}

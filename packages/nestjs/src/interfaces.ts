import type { ModuleMetadata, Type } from '@nestjs/common';
import type {
  AuthorizeJoinContext,
  AuthorizeJoinResult,
  MeetingEventsConfig,
  MeetingServerOptions,
} from '@scriptechn/meet-server';

export interface MeetingModuleOptions extends MeetingServerOptions {
  /** Register MeetingModule as a global NestJS module (default: false). */
  global?: boolean;
  /** WebSocket path to attach to the NestJS HTTP server (default: '/meet-ws'). */
  path?: string;
  /** Automatically attach MeetingServer to NestJS's HttpAdapterHost on bootstrap (default: true). */
  autoAttach?: boolean;
}

export interface MeetingOptionsFactory {
  createMeetingOptions(): Promise<MeetingModuleOptions> | MeetingModuleOptions;
}

export interface MeetingModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  /** Register MeetingModule as a global NestJS module (default: false). */
  global?: boolean;
  useFactory?: (
    ...args: any[]
  ) => Promise<MeetingModuleOptions> | MeetingModuleOptions;
  inject?: any[];
  useClass?: Type<MeetingOptionsFactory>;
  useExisting?: Type<MeetingOptionsFactory>;
}

/**
 * Clean interface for NestJS services implementing join authorization.
 */
export interface MeetingAuthProvider {
  authorizeJoin(ctx: AuthorizeJoinContext): Promise<AuthorizeJoinResult>;
}

/**
 * Clean interface for NestJS services implementing meeting lifecycle & audit hooks.
 */
export type MeetingLifecycleHooks = MeetingEventsConfig;

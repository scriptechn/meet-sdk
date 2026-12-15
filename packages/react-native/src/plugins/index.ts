import type { MeetingPlugin } from '@scriptechn/meet-react-core';
import { createMobileChatPlugin, type MobileChatPluginOptions } from './chat-plugin.js';
import {
  createMobileParticipantsPlugin,
  type MobileParticipantsPluginOptions,
} from './participants-plugin.js';
import {
  createMobileRecordingPlugin,
  type MobileRecordingPluginOptions,
} from './recording-plugin.js';

export * from './chat-plugin.js';
export * from './participants-plugin.js';
export * from './recording-plugin.js';

export interface DefaultMobilePluginsOptions {
  readonly chat?: MobileChatPluginOptions | false;
  readonly participants?: MobileParticipantsPluginOptions | false;
  readonly recording?: MobileRecordingPluginOptions | false;
}

/**
 * Convenience helper returning the standard built-in mobile plugins
 * (Encrypted Chat + S3 Upload, Participants + Lobby/Moderation, Recording + Consent).
 */
export function createDefaultMobilePlugins(
  options: DefaultMobilePluginsOptions = {},
): readonly MeetingPlugin[] {
  const plugins: MeetingPlugin[] = [];
  if (options.chat !== false) {
    plugins.push(createMobileChatPlugin(options.chat));
  }
  if (options.participants !== false) {
    plugins.push(createMobileParticipantsPlugin(options.participants));
  }
  if (options.recording !== false) {
    plugins.push(createMobileRecordingPlugin(options.recording));
  }
  return plugins;
}

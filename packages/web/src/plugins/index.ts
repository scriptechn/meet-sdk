import type { MeetingPlugin } from '@scriptechn/meet-react-core';
import { createChatPlugin, type ChatPluginOptions } from './chat-plugin.js';
import {
  createParticipantsPlugin,
  type ParticipantsPluginOptions,
} from './participants-plugin.js';
import {
  createRecordingPlugin,
  type RecordingPluginOptions,
} from './recording-plugin.js';

export { createChatPlugin, type ChatPluginOptions } from './chat-plugin.js';
export {
  createParticipantsPlugin,
  type ParticipantsPluginOptions,
} from './participants-plugin.js';
export { createRecordingPlugin, type RecordingPluginOptions } from './recording-plugin.js';

export interface BuiltInPluginsConfig {
  /** Enable built-in encrypted Chat + S3 file upload plugin (default: `true`). */
  readonly chat?: boolean | ChatPluginOptions;
  /** Enable built-in Participants + Lobby + Moderation plugin (default: `true`). */
  readonly participants?: boolean | ParticipantsPluginOptions;
  /** Enable built-in Recording + Consent Gate plugin (default: `true`). */
  readonly recording?: boolean | RecordingPluginOptions;
}

/**
 * Composes the enabled built-in `@scriptechn/meet-web` plugins.
 * All three default to enabled; host apps can disable any built-in plugin (e.g. `{ chat: false }`)
 * to plug in their own custom replacement.
 */
export function createBuiltInPlugins(config: BuiltInPluginsConfig = {}): MeetingPlugin[] {
  const plugins: MeetingPlugin[] = [];

  if (config.chat !== false) {
    plugins.push(createChatPlugin(typeof config.chat === 'object' ? config.chat : undefined));
  }
  if (config.participants !== false) {
    plugins.push(
      createParticipantsPlugin(
        typeof config.participants === 'object' ? config.participants : undefined,
      ),
    );
  }
  if (config.recording !== false) {
    plugins.push(
      createRecordingPlugin(
        typeof config.recording === 'object' ? config.recording : undefined,
      ),
    );
  }

  return plugins;
}

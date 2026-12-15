import { defaultMeetLabels, type MeetLabelKey, type MeetLabels } from '../theme.js';

const BUILT_IN_TEXT: Readonly<Record<string, readonly MeetLabelKey[]>> = {
  'builtin:chat': ['chat'],
  'builtin:participants': ['participants', 'people'],
  'builtin:recording': ['record'],
};

/**
 * Plugin titles and toolbar labels are plain strings fixed when the plugin is created. This maps a
 * built-in plugin's default text to the current label at render time, so changing language
 * never recreates the plugin (which would drop chat drafts). Text the host set is left alone.
 */
export function builtInTitle(pluginId: string, text: string, labels: MeetLabels): string {
  const key = BUILT_IN_TEXT[pluginId]?.find((k) => defaultMeetLabels[k] === text);
  return key ? labels[key] : text;
}

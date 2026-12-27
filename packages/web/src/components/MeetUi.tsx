import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { MeetFormatters } from '@scriptechn/meet-react-core';
import {
  defaultMeetLabels,
  getMeetThemeStyle,
  type MeetBrandConfig,
  type MeetDirection,
  type MeetLabels,
  type MeetTheme,
} from '../theme.js';
import { formatBytes, formatTime } from '../utils.js';

export interface MeetUiValue {
  /** `undefined` means the stylesheet defaults (identical to `meetDarkTheme`) are in effect. */
  readonly theme?: MeetTheme;
  readonly brand: MeetBrandConfig;
  readonly labels: MeetLabels;
  /** Display names for participant roles, e.g. `{ host: 'Moderator' }`. */
  readonly roleLabels: Readonly<Record<string, string>>;
  readonly formatters: MeetFormatters;
  /** `undefined` inherits the direction of the host page. */
  readonly dir?: MeetDirection;
}

export interface MeetUiOptions {
  readonly theme?: MeetTheme;
  readonly brand?: MeetBrandConfig;
  readonly labels?: Partial<MeetLabels>;
  readonly roleLabels?: Readonly<Record<string, string>>;
  /** How chat times, file sizes and refused files are written. The browser's format is the default. */
  readonly formatters?: MeetFormatters;
  readonly dir?: MeetDirection;
}

const EMPTY_BRAND: MeetBrandConfig = Object.freeze({});
const EMPTY_ROLE_LABELS: Readonly<Record<string, string>> = Object.freeze({});
const NO_FORMATTERS: MeetFormatters = Object.freeze({});

export const MeetUiContext = createContext<MeetUiValue>({
  brand: EMPTY_BRAND,
  labels: defaultMeetLabels,
  roleLabels: EMPTY_ROLE_LABELS,
  formatters: NO_FORMATTERS,
});

/** Active theme, brand, labels and direction. Works in any component rendered inside the SDK. */
export function useMeetUi(): MeetUiValue {
  return useContext(MeetUiContext);
}

/** Writes chat times and file sizes the way the host asked for. */
export function useChatFormat(): {
  readonly time: (timestamp: number) => string;
  readonly fileSize: (bytes: number) => string;
} {
  const { time, fileSize } = useContext(MeetUiContext).formatters;
  return { time: time ?? formatTime, fileSize: fileSize ?? formatBytes };
}

export function useMeetLabels(): MeetLabels {
  return useContext(MeetUiContext).labels;
}

/** Merges label overrides, ignoring explicit `undefined` values from partial translations. */
export function resolveMeetLabels(
  overrides?: Partial<MeetLabels>,
  base: MeetLabels = defaultMeetLabels,
): MeetLabels {
  if (!overrides) return base;
  const defined = Object.entries(overrides).filter(([, value]) => value !== undefined);
  return { ...base, ...Object.fromEntries(defined) };
}

/** Role text for display: the host's `roleLabels` entry, or the raw role with a capital letter. */
export function formatRole(role: string, roleLabels: Readonly<Record<string, string>>): string {
  return roleLabels[role] ?? role.charAt(0).toUpperCase() + role.slice(1);
}

/** Options resolved on top of any enclosing `<MeetThemeProvider>`. */
export function useMeetUiValue(options: MeetUiOptions): MeetUiValue {
  const parent = useContext(MeetUiContext);
  const theme = options.theme ?? parent.theme;
  const brand = options.brand ?? parent.brand;
  const roleLabels = options.roleLabels ?? parent.roleLabels;
  const formatters = options.formatters ?? parent.formatters;
  const dir = options.dir ?? parent.dir;
  const labels = useMemo(
    () => resolveMeetLabels(options.labels, parent.labels),
    [options.labels, parent.labels],
  );
  return useMemo(
    () => ({ theme, brand, labels, roleLabels, formatters, dir }),
    [theme, brand, labels, roleLabels, formatters, dir],
  );
}

export interface MeetThemeProviderProps extends MeetUiOptions {
  readonly className?: string;
  readonly children?: ReactNode;
}

/**
 * Scoped theme wrapper for composing SDK pieces (`VideoTile`, `SidePanelDrawer`, …) without
 * `<MeetingScreen>`. Renders one `<div class="meet-theme">` and touches nothing outside it.
 */
export function MeetThemeProvider({
  className,
  children,
  ...options
}: MeetThemeProviderProps): ReactNode {
  const value = useMeetUiValue(options);
  return (
    <MeetUiContext.Provider value={value}>
      <div
        className={['meet-theme', className ?? ''].filter(Boolean).join(' ')}
        style={value.theme ? getMeetThemeStyle(value.theme) : undefined}
        dir={value.dir}
        data-meet-theme={value.theme?.name}
      >
        {children}
      </div>
    </MeetUiContext.Provider>
  );
}

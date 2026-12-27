import {
  createContext,
  createElement,
  useContext,
  useMemo,
  useRef,
  type ComponentType,
  type ReactNode,
} from 'react';
import type { MeetFormatters } from '@scriptechn/meet-react-core';
import {
  DEFAULT_MOBILE_MEET_LABELS,
  mergeMobileMeetLabels,
  type MobileMeetLabels,
} from './labels.js';

export {
  DEFAULT_MOBILE_MEET_LABELS,
  arabicMobileMeetLabels,
  mergeMobileMeetLabels,
  type MobileMeetLabels,
} from './labels.js';

// ============================================================================
// Token contracts
// ============================================================================

export type MobileMeetColorScheme = 'dark' | 'light';

export interface MobileMeetColorTokens {
  /** App background behind every meeting phase. */
  readonly canvas: string;
  /** Background of video tiles and camera-off slates. */
  readonly stage: string;
  /** Bottom sheets and cards that sit on the canvas. */
  readonly surface: string;
  /** Rows, fields and cards that sit on a `surface`. */
  readonly surfaceMuted: string;
  readonly surfacePressed: string;
  readonly hairline: string;
  readonly scrim: string;
  readonly switchThumb: string;

  readonly text: string;
  readonly textMuted: string;

  /** Rings, icons and switches. */
  readonly accent: string;
  /** Filled buttons that carry `onAccent` text. */
  readonly accentStrong: string;
  readonly onAccent: string;
  readonly accentSoft: string;
  /** Accent-coloured text on `surface` or `accentSoft`. */
  readonly accentText: string;

  readonly success: string;
  readonly successSoft: string;
  readonly successText: string;
  readonly warning: string;
  readonly warningSoft: string;
  readonly warningText: string;
  readonly danger: string;
  readonly onDanger: string;
  readonly dangerSoft: string;
  readonly dangerText: string;

  /** Floating top bar and control dock. */
  readonly glass: string;
  readonly glassBorder: string;
  readonly glassText: string;
  readonly glassTextMuted: string;
  readonly control: string;
  readonly controlPressed: string;
  readonly controlIcon: string;
  /** Inverted fill for a control the user has switched off (mic muted, camera off). */
  readonly controlOff: string;
  readonly controlOffIcon: string;

  /** Labels drawn directly over video. These stay dark in every scheme so they remain legible. */
  readonly mediaGlass: string;
  readonly mediaText: string;
  readonly mediaHairline: string;
  readonly mediaSignalGood: string;
  readonly mediaSignalFair: string;
  readonly mediaSignalPoor: string;
  readonly mediaSignalEmpty: string;
  readonly activeSpeaker: string;

  readonly bubbleMine: string;
  readonly bubbleMineText: string;
  readonly bubbleOther: string;
  readonly bubbleOtherText: string;

  /** Tonal background / foreground pairs assigned to participants by name. */
  readonly avatars: readonly (readonly [background: string, foreground: string])[];
}

export interface MobileMeetRadiusTokens {
  readonly small: number;
  readonly medium: number;
  readonly large: number;
  readonly tile: number;
  readonly selfView: number;
  readonly sheet: number;
  readonly pill: number;
}

export type MobileMeetTextStyle = {
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly fontWeight: '400' | '500' | '600' | '700' | '800';
  readonly letterSpacing?: number;
  readonly fontFamily?: string;
};

export interface MobileMeetTypographyTokens {
  readonly display: MobileMeetTextStyle;
  readonly title: MobileMeetTextStyle;
  readonly headline: MobileMeetTextStyle;
  readonly body: MobileMeetTextStyle;
  readonly label: MobileMeetTextStyle;
  readonly footnote: MobileMeetTextStyle;
  readonly caption: MobileMeetTextStyle;
}

/** A platform shadow: iOS `shadow*` props plus Android `elevation`. */
export type MobileMeetShadow = {
  readonly shadowColor: string;
  readonly shadowOpacity: number;
  readonly shadowRadius: number;
  readonly shadowOffset: { readonly width: number; readonly height: number };
  readonly elevation: number;
};

export interface MobileMeetShadowTokens {
  readonly floating: MobileMeetShadow;
  readonly sheet: MobileMeetShadow;
}

export interface MobileMeetThemeTokens {
  readonly colors: MobileMeetColorTokens;
  readonly radii: MobileMeetRadiusTokens;
  readonly typography: MobileMeetTypographyTokens;
  readonly shadows: MobileMeetShadowTokens;
}

export interface MobileMeetBrandConfig {
  /** Product or organisation name shown in the header and on the pre-join and post-call screens. */
  readonly name?: string;
  /** Any React Native element (image, SVG, text). Sized by the host; about 28pt tall works best. */
  readonly logo?: ReactNode;
}

export interface MobileMeetIconProps {
  readonly size: number;
  readonly color: string;
}

/** Replaces built-in glyphs by name (see `MeetIconName`) with the host's own icon components. */
export type MobileMeetIconOverrides = Readonly<
  Record<string, ComponentType<MobileMeetIconProps> | undefined>
>;

export interface MobileMeetTheme {
  readonly name: string;
  readonly colorScheme: MobileMeetColorScheme;
  readonly tokens: MobileMeetThemeTokens;
  readonly brand?: MobileMeetBrandConfig;
  readonly labels?: Partial<MobileMeetLabels>;
  readonly icons?: MobileMeetIconOverrides;
  /**
   * `true` mirrors the layout, `false` forces left-to-right. Leave undefined to follow the
   * host app's `I18nManager` direction.
   */
  readonly rtl?: boolean;
}

// ============================================================================
// createMobileMeetTheme
// ============================================================================

export interface MobileMeetThemeTokenOverrides {
  readonly colors?: Partial<MobileMeetColorTokens>;
  readonly radii?: Partial<MobileMeetRadiusTokens>;
  readonly typography?: {
    readonly [K in keyof MobileMeetTypographyTokens]?: Partial<MobileMeetTextStyle>;
  };
  readonly shadows?: {
    readonly [K in keyof MobileMeetShadowTokens]?: Partial<MobileMeetShadow>;
  };
}

/** One family for every weight, or a family per weight for static custom fonts. */
export type MobileMeetFontFamily =
  | string
  | Readonly<Partial<Record<MobileMeetTextStyle['fontWeight'], string>>>;

export interface CreateMobileMeetThemeOptions {
  /** Preset to start from. Defaults to `mobileMeetDarkTheme`. */
  readonly base?: MobileMeetTheme;
  readonly name?: string;
  readonly colorScheme?: MobileMeetColorScheme;
  readonly tokens?: MobileMeetThemeTokenOverrides;
  readonly fontFamily?: MobileMeetFontFamily;
  readonly brand?: MobileMeetBrandConfig;
  readonly labels?: Partial<MobileMeetLabels>;
  readonly icons?: MobileMeetIconOverrides;
  readonly rtl?: boolean;
}

function mergeNested<T extends object>(
  base: T,
  overrides?: { readonly [K in keyof T]?: Partial<T[K]> },
): T {
  if (!overrides) return base;
  const next = { ...base };
  for (const key of Object.keys(overrides) as (keyof T)[]) {
    next[key] = { ...base[key], ...overrides[key] };
  }
  return next;
}

function applyFontFamily(
  typography: MobileMeetTypographyTokens,
  fontFamily?: MobileMeetFontFamily,
): MobileMeetTypographyTokens {
  if (!fontFamily) return typography;
  const entries = Object.entries(typography) as [
    keyof MobileMeetTypographyTokens,
    MobileMeetTextStyle,
  ][];
  return Object.fromEntries(
    entries.map(([role, style]) => {
      const family = typeof fontFamily === 'string' ? fontFamily : fontFamily[style.fontWeight];
      return [role, family ? { ...style, fontFamily: family } : style];
    }),
  ) as unknown as MobileMeetTypographyTokens;
}

/**
 * Derives a complete theme from a preset. Every option is a partial override.
 *
 * ```ts
 * const acmeTheme = createMobileMeetTheme({
 *   base: mobileMeetLightTheme,
 *   tokens: { colors: { accent: '#7c3aed', accentStrong: '#6d28d9' } },
 *   brand: { name: 'Acme Care', logo: <AcmeLogo /> },
 *   labels: { join: 'Join visit', endCall: 'End visit' },
 * });
 * ```
 *
 * Create themes outside render (or memoise them): styles are cached per token set.
 */
export function createMobileMeetTheme(
  options: CreateMobileMeetThemeOptions = {},
): MobileMeetTheme {
  const base = options.base ?? mobileMeetDarkTheme;
  const tokens: MobileMeetThemeTokens = {
    colors: { ...base.tokens.colors, ...options.tokens?.colors },
    radii: { ...base.tokens.radii, ...options.tokens?.radii },
    typography: mergeNested(
      applyFontFamily(base.tokens.typography, options.fontFamily),
      options.tokens?.typography,
    ),
    shadows: mergeNested(base.tokens.shadows, options.tokens?.shadows),
  };
  return {
    name: options.name ?? base.name,
    colorScheme: options.colorScheme ?? base.colorScheme,
    tokens,
    brand: options.brand ? { ...base.brand, ...options.brand } : base.brand,
    labels: options.labels ? { ...base.labels, ...options.labels } : base.labels,
    icons: options.icons ? { ...base.icons, ...options.icons } : base.icons,
    rtl: options.rtl ?? base.rtl,
  };
}

// ============================================================================
// Presets
// ============================================================================

const RADII: MobileMeetRadiusTokens = {
  small: 10,
  medium: 14,
  large: 20,
  tile: 18,
  selfView: 18,
  sheet: 24,
  pill: 999,
};

const TYPOGRAPHY: MobileMeetTypographyTokens = {
  display: { fontSize: 28, lineHeight: 34, fontWeight: '700', letterSpacing: -0.4 },
  title: { fontSize: 20, lineHeight: 26, fontWeight: '700', letterSpacing: -0.2 },
  headline: { fontSize: 16, lineHeight: 22, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 21, fontWeight: '400' },
  label: { fontSize: 14, lineHeight: 19, fontWeight: '600' },
  footnote: { fontSize: 13, lineHeight: 18, fontWeight: '400' },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
};

function createShadows(color: string, strength: number): MobileMeetShadowTokens {
  return {
    floating: {
      shadowColor: color,
      shadowOpacity: strength,
      shadowRadius: 20,
      shadowOffset: { width: 0, height: 8 },
      elevation: 10,
    },
    sheet: {
      shadowColor: color,
      shadowOpacity: strength,
      shadowRadius: 28,
      shadowOffset: { width: 0, height: -6 },
      elevation: 24,
    },
  };
}

const MEDIA_COLORS = {
  mediaGlass: 'rgba(9, 13, 20, 0.62)',
  mediaText: '#ffffff',
  mediaHairline: 'rgba(255, 255, 255, 0.22)',
  mediaSignalGood: '#4cd98f',
  mediaSignalFair: '#f6bd4f',
  mediaSignalPoor: '#ff6b76',
  mediaSignalEmpty: 'rgba(255, 255, 255, 0.35)',
  switchThumb: '#ffffff',
} as const;

/** Obsidian studio canvas with dark translucent controls. The default theme. */
export const mobileMeetDarkTheme: MobileMeetTheme = {
  name: 'meet-dark',
  colorScheme: 'dark',
  tokens: {
    colors: {
      canvas: '#0b0f17',
      stage: '#141a25',
      surface: '#151b27',
      surfaceMuted: '#1f2735',
      surfacePressed: '#2a3446',
      hairline: 'rgba(255, 255, 255, 0.09)',
      scrim: 'rgba(3, 5, 9, 0.6)',
      text: '#f4f6fa',
      textMuted: '#a3adbe',
      accent: '#6ea1ff',
      accentStrong: '#2f66e0',
      onAccent: '#ffffff',
      accentSoft: 'rgba(110, 161, 255, 0.16)',
      accentText: '#a5c4ff',
      success: '#34c77b',
      successSoft: 'rgba(52, 199, 123, 0.16)',
      successText: '#86e3b1',
      warning: '#f2b03d',
      warningSoft: 'rgba(242, 176, 61, 0.16)',
      warningText: '#f8d08a',
      danger: '#d92d3c',
      onDanger: '#ffffff',
      dangerSoft: 'rgba(240, 82, 96, 0.17)',
      dangerText: '#ffa8af',
      glass: 'rgba(20, 26, 37, 0.84)',
      glassBorder: 'rgba(255, 255, 255, 0.1)',
      glassText: '#f4f6fa',
      glassTextMuted: '#b3bccb',
      control: 'rgba(255, 255, 255, 0.12)',
      controlPressed: 'rgba(255, 255, 255, 0.24)',
      controlIcon: '#f4f6fa',
      controlOff: '#f4f6fa',
      controlOffIcon: '#141a25',
      ...MEDIA_COLORS,
      activeSpeaker: '#6ea1ff',
      bubbleMine: '#2f66e0',
      bubbleMineText: '#ffffff',
      bubbleOther: '#1f2735',
      bubbleOtherText: '#f4f6fa',
      avatars: [
        ['#2b3a5c', '#c3d5ff'],
        ['#25463f', '#b5ebdc'],
        ['#4a3450', '#f0cdf6'],
        ['#513b2a', '#fbd9ba'],
        ['#3d3a5e', '#d5d1ff'],
      ],
    },
    radii: RADII,
    typography: TYPOGRAPHY,
    shadows: createShadows('#000000', 0.38),
  },
};

const LIGHT_AVATARS: MobileMeetColorTokens['avatars'] = [
  ['#d3e0fb', '#26437f'],
  ['#cdeae2', '#1d5a4c'],
  ['#ecd9f0', '#683573'],
  ['#f7e0cb', '#7a4517'],
  ['#dcdaf6', '#433c87'],
];

/** Clean daylight studio. */
export const mobileMeetLightTheme: MobileMeetTheme = {
  name: 'meet-light',
  colorScheme: 'light',
  tokens: {
    colors: {
      canvas: '#f3f5f9',
      stage: '#e3e8f0',
      surface: '#ffffff',
      surfaceMuted: '#f1f4f8',
      surfacePressed: '#e2e8f0',
      hairline: 'rgba(22, 32, 51, 0.1)',
      scrim: 'rgba(18, 25, 40, 0.38)',
      text: '#162033',
      textMuted: '#566176',
      accent: '#2f66e0',
      accentStrong: '#2557c7',
      onAccent: '#ffffff',
      accentSoft: '#e5edfd',
      accentText: '#1f4cb0',
      success: '#1c9a5b',
      successSoft: '#def4e8',
      successText: '#10683b',
      warning: '#c97a08',
      warningSoft: '#fdf0d7',
      warningText: '#7f4c04',
      danger: '#cf2535',
      onDanger: '#ffffff',
      dangerSoft: '#fde7e9',
      dangerText: '#a51a28',
      glass: 'rgba(255, 255, 255, 0.92)',
      glassBorder: 'rgba(22, 32, 51, 0.08)',
      glassText: '#162033',
      glassTextMuted: '#566176',
      control: '#e9edf4',
      controlPressed: '#d8dfea',
      controlIcon: '#162033',
      controlOff: '#162033',
      controlOffIcon: '#ffffff',
      ...MEDIA_COLORS,
      activeSpeaker: '#2f66e0',
      bubbleMine: '#2557c7',
      bubbleMineText: '#ffffff',
      bubbleOther: '#eef2f7',
      bubbleOtherText: '#162033',
      avatars: LIGHT_AVATARS,
    },
    radii: RADII,
    typography: TYPOGRAPHY,
    shadows: createShadows('#1a2740', 0.16),
  },
};

/** Medical-grade white and slate surfaces with a restrained clinical teal. */
export const mobileClinicalLightTheme: MobileMeetTheme = {
  name: 'clinical-light',
  colorScheme: 'light',
  tokens: {
    ...mobileMeetLightTheme.tokens,
    colors: {
      ...mobileMeetLightTheme.tokens.colors,
      canvas: '#f4f7f8',
      stage: '#e1e9eb',
      surfaceMuted: '#f1f5f6',
      surfacePressed: '#dfe8ea',
      hairline: 'rgba(19, 42, 48, 0.1)',
      text: '#14262b',
      textMuted: '#52666c',
      accent: '#0d9488',
      accentStrong: '#0f766e',
      accentSoft: '#dcf2ef',
      accentText: '#0b5f58',
      glassBorder: 'rgba(19, 42, 48, 0.08)',
      glassText: '#14262b',
      glassTextMuted: '#52666c',
      control: '#e6eef0',
      controlPressed: '#d3e0e3',
      controlIcon: '#14262b',
      controlOff: '#14262b',
      activeSpeaker: '#0d9488',
      bubbleMine: '#0f766e',
      bubbleOther: '#ecf2f3',
      bubbleOtherText: '#14262b',
    },
    shadows: createShadows('#12333a', 0.15),
  },
};

// ============================================================================
// Provider & hooks
// ============================================================================

/** A theme with its labels completed against the defaults. */
export interface ResolvedMobileMeetTheme extends Omit<MobileMeetTheme, 'labels' | 'brand'> {
  readonly labels: MobileMeetLabels;
  readonly formatters: MeetFormatters;
}

const EMPTY_BRAND: MobileMeetBrandConfig = Object.freeze({});

const DEFAULT_RESOLVED_THEME: ResolvedMobileMeetTheme = {
  name: mobileMeetDarkTheme.name,
  colorScheme: mobileMeetDarkTheme.colorScheme,
  tokens: mobileMeetDarkTheme.tokens,
  labels: DEFAULT_MOBILE_MEET_LABELS,
  formatters: {},
};

// Brand is a separate context: a host that passes `logo={<Logo />}` inline creates a new
// element per render, which must not invalidate every themed component and video tile.
const ThemeContext = createContext<ResolvedMobileMeetTheme | null>(null);
const BrandContext = createContext<MobileMeetBrandConfig>(EMPTY_BRAND);

function shallowEqual(a: object | undefined, b: object | undefined): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b) return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const keys = Object.keys(aRecord);
  return (
    keys.length === Object.keys(bRecord).length &&
    keys.every((key) => key in bRecord && Object.is(aRecord[key], bRecord[key]))
  );
}

/** Keeps the previous reference while an inline object literal stays shallowly equal. */
function useShallowStable<T extends object | undefined>(value: T): T {
  const ref = useRef(value);
  if (!shallowEqual(ref.current, value)) {
    ref.current = value;
  }
  return ref.current;
}

export interface MobileMeetThemeProviderProps {
  /** Defaults to the enclosing provider's theme, then `mobileMeetDarkTheme`. */
  readonly theme?: MobileMeetTheme;
  readonly brand?: MobileMeetBrandConfig;
  readonly labels?: Partial<MobileMeetLabels>;
  /** How chat times, file sizes and refused files are written. */
  readonly formatters?: MeetFormatters;
  readonly rtl?: boolean;
  readonly children?: ReactNode;
}

/**
 * Themes every `@scriptechn/meet-react-native` component beneath it. `<MobileMeetingScreen>`
 * mounts one for you; wrap your own screens in it to share tokens, labels and icons with
 * custom plugins and standalone components.
 */
export function MobileMeetThemeProvider({
  theme,
  brand,
  labels,
  formatters,
  rtl,
  children,
}: MobileMeetThemeProviderProps): ReactNode {
  const parentTheme = useContext(ThemeContext);
  const parentBrand = useContext(BrandContext);
  const stableLabels = useShallowStable(labels);
  const stableFormatters = useShallowStable(formatters);

  const resolved = useMemo<ResolvedMobileMeetTheme>(() => {
    const inherited = parentTheme ?? DEFAULT_RESOLVED_THEME;
    const baseLabels = mergeMobileMeetLabels(inherited.labels, theme?.labels);
    return {
      name: theme?.name ?? inherited.name,
      colorScheme: theme?.colorScheme ?? inherited.colorScheme,
      tokens: theme?.tokens ?? inherited.tokens,
      icons: theme?.icons ?? inherited.icons,
      labels: mergeMobileMeetLabels(baseLabels, stableLabels),
      formatters: stableFormatters ?? inherited.formatters,
      rtl: rtl ?? theme?.rtl ?? inherited.rtl,
    };
  }, [parentTheme, theme, stableLabels, stableFormatters, rtl]);

  const resolvedBrand = useShallowStable<MobileMeetBrandConfig>({
    ...parentBrand,
    ...theme?.brand,
    ...brand,
  });

  return createElement(
    ThemeContext.Provider,
    { value: resolved },
    createElement(BrandContext.Provider, { value: resolvedBrand }, children),
  );
}

/** Active theme with complete labels. Safe to call outside a provider (returns the dark preset). */
export function useMobileMeetTheme(): ResolvedMobileMeetTheme {
  return useContext(ThemeContext) ?? DEFAULT_RESOLVED_THEME;
}

export function useMobileMeetLabels(): MobileMeetLabels {
  return useMobileMeetTheme().labels;
}

export function useMobileMeetBrand(): MobileMeetBrandConfig {
  return useContext(BrandContext);
}

/** Root style that mirrors a subtree when `rtl` is set, independent of `I18nManager`. */
export function directionStyle(rtl: boolean | undefined): { direction: 'rtl' | 'ltr' } | null {
  return rtl === undefined ? null : { direction: rtl ? 'rtl' : 'ltr' };
}

type StyleRecord = Record<string, Record<string, unknown>>;

/**
 * Declares styles as a function of theme tokens and returns a hook that resolves them.
 * Results are cached per token set, so style objects keep their identity between renders.
 */
export function createThemedStyles<T extends StyleRecord>(
  factory: (tokens: MobileMeetThemeTokens) => T,
): () => T {
  const cache = new WeakMap<MobileMeetThemeTokens, T>();
  return function useThemedStyles(): T {
    const { tokens } = useMobileMeetTheme();
    let styles = cache.get(tokens);
    if (!styles) {
      styles = factory(tokens);
      cache.set(tokens, styles);
    }
    return styles;
  };
}

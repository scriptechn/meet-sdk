import {
  createContext,
  createElement,
  useContext,
  type ComponentType,
  type ReactNode,
} from 'react';

export interface RNLayoutRectangle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface RNLayoutEvent {
  readonly nativeEvent: {
    readonly layout: RNLayoutRectangle;
  };
}

export type RNStyleValue = Record<string, unknown> | false | null | undefined;
export type RNStyle = RNStyleValue | readonly RNStyle[];

export interface RNCommonProps {
  readonly style?: RNStyle;
  readonly testID?: string;
  readonly accessibilityLabel?: string;
  readonly accessibilityRole?: string;
  readonly accessibilityState?: Record<string, unknown>;
  readonly accessibilityHint?: string;
  readonly accessibilityValue?: Record<string, unknown>;
  readonly accessibilityLiveRegion?: 'none' | 'polite' | 'assertive';
  readonly accessible?: boolean;
  readonly pointerEvents?: 'box-none' | 'none' | 'box-only' | 'auto';
  readonly children?: ReactNode;
}

export interface RNViewProps extends RNCommonProps {
  readonly onLayout?: (event: RNLayoutEvent) => void;
}

export interface RNTextProps extends RNCommonProps {
  readonly numberOfLines?: number;
  readonly ellipsizeMode?: 'head' | 'middle' | 'tail' | 'clip';
  readonly onPress?: () => void;
}

export interface RNPressableProps extends Omit<RNCommonProps, 'style' | 'children'> {
  readonly onLayout?: (event: RNLayoutEvent) => void;
  readonly style?: RNStyle | ((state: { readonly pressed: boolean }) => RNStyle);
  readonly children?: ReactNode | ((state: { readonly pressed: boolean }) => ReactNode);
  readonly disabled?: boolean | null;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
  readonly hitSlop?: number | { top?: number; bottom?: number; left?: number; right?: number };
}

export interface RNScrollViewProps extends RNCommonProps {
  readonly horizontal?: boolean;
  readonly contentContainerStyle?: RNStyle;
  readonly showsVerticalScrollIndicator?: boolean;
  readonly showsHorizontalScrollIndicator?: boolean;
  readonly keyboardShouldPersistTaps?: 'always' | 'never' | 'handled';
  readonly onContentSizeChange?: (width: number, height: number) => void;
  readonly onLayout?: (event: RNLayoutEvent) => void;
  readonly ref?: { current: RNScrollViewHandle | null };
}

export interface RNScrollViewHandle {
  scrollToEnd?(options?: { readonly animated?: boolean }): void;
  scrollTo?(options: { readonly x?: number; readonly y?: number; readonly animated?: boolean }): void;
}

export interface RNTextInputProps extends RNCommonProps {
  readonly value?: string;
  readonly defaultValue?: string;
  readonly placeholder?: string;
  readonly placeholderTextColor?: string;
  readonly editable?: boolean;
  readonly multiline?: boolean;
  readonly numberOfLines?: number;
  readonly autoCapitalize?: 'none' | 'sentences' | 'words' | 'characters';
  readonly autoCorrect?: boolean;
  readonly keyboardType?: string;
  readonly returnKeyType?: string;
  readonly onChangeText?: (text: string) => void;
  readonly onSubmitEditing?: () => void;
}

export interface RNModalProps {
  readonly visible?: boolean;
  readonly transparent?: boolean;
  readonly animationType?: 'none' | 'slide' | 'fade';
  readonly presentationStyle?: string;
  readonly onRequestClose?: () => void;
  /** Android: draw behind the status and navigation bars so the scrim covers the full screen. */
  readonly statusBarTranslucent?: boolean;
  readonly navigationBarTranslucent?: boolean;
  readonly testID?: string;
  readonly children?: ReactNode;
}

export interface RNSafeAreaViewProps extends RNViewProps {}

export interface RNActivityIndicatorProps {
  readonly size?: 'small' | 'large' | number;
  readonly color?: string;
  readonly animating?: boolean;
  readonly style?: RNStyle;
  readonly testID?: string;
}

export type RNImageSource =
  | { readonly uri: string; readonly headers?: Readonly<Record<string, string>> }
  | number;

export type RNImageResizeMode = 'cover' | 'contain' | 'stretch' | 'repeat' | 'center';

export interface RNImageProps extends Omit<RNCommonProps, 'children'> {
  readonly source: RNImageSource;
  readonly resizeMode?: RNImageResizeMode;
  readonly onLoad?: () => void;
  readonly onLoadEnd?: () => void;
  readonly onError?: (error?: unknown) => void;
}

export interface RNLinkingLike {
  openURL(url: string): Promise<unknown>;
  canOpenURL?(url: string): Promise<boolean>;
}

export interface RNPlatformLike {
  readonly OS: 'ios' | 'android' | 'web' | 'macos' | 'windows' | string;
}

export interface RNKeyboardAvoidingViewProps extends RNViewProps {
  readonly behavior?: 'height' | 'position' | 'padding';
  readonly keyboardVerticalOffset?: number;
}

/** Opaque handle accepted by `Animated.View` styles. */
export interface RNAnimatedValue {
  setValue(value: number): void;
  interpolate(config: {
    readonly inputRange: readonly number[];
    readonly outputRange: readonly (number | string)[];
    readonly extrapolate?: 'clamp' | 'extend' | 'identity';
  }): unknown;
}

export interface RNAnimation {
  start(callback?: (result: { readonly finished: boolean }) => void): void;
  stop(): void;
}

export interface RNAnimatedLike {
  readonly Value: new (value: number) => RNAnimatedValue;
  readonly View: ComponentType<RNViewProps>;
  timing(
    value: RNAnimatedValue,
    config: {
      readonly toValue: number;
      readonly duration?: number;
      readonly easing?: (t: number) => number;
      readonly useNativeDriver: boolean;
    },
  ): RNAnimation;
  sequence(animations: readonly RNAnimation[]): RNAnimation;
  loop(animation: RNAnimation): RNAnimation;
}

export interface RNGestureState {
  readonly dx: number;
  readonly dy: number;
  readonly vy: number;
}

export interface RNPanResponderLike {
  create(config: {
    readonly onMoveShouldSetPanResponder?: (event: unknown, gesture: RNGestureState) => boolean;
    readonly onPanResponderMove?: (event: unknown, gesture: RNGestureState) => void;
    readonly onPanResponderRelease?: (event: unknown, gesture: RNGestureState) => void;
    readonly onPanResponderTerminate?: (event: unknown, gesture: RNGestureState) => void;
  }): { readonly panHandlers: Record<string, unknown> };
}

export interface RNAccessibilityInfoLike {
  isReduceMotionEnabled?(): Promise<boolean>;
}

export interface RNBackHandlerLike {
  addEventListener(
    event: 'hardwareBackPress',
    handler: () => boolean,
  ): { readonly remove: () => void };
}

export interface RNPrimitives {
  readonly View: ComponentType<RNViewProps>;
  readonly Text: ComponentType<RNTextProps>;
  readonly Pressable: ComponentType<RNPressableProps>;
  readonly ScrollView: ComponentType<RNScrollViewProps>;
  readonly TextInput: ComponentType<RNTextInputProps>;
  readonly Modal: ComponentType<RNModalProps>;
  readonly SafeAreaView: ComponentType<RNSafeAreaViewProps>;
  readonly ActivityIndicator: ComponentType<RNActivityIndicatorProps>;
  readonly Image: ComponentType<RNImageProps>;
  readonly Linking?: RNLinkingLike;
  readonly Platform?: RNPlatformLike;
  // Optional platform services. Components degrade to static layouts when they are absent.
  readonly KeyboardAvoidingView?: ComponentType<RNKeyboardAvoidingViewProps>;
  readonly Animated?: RNAnimatedLike;
  readonly PanResponder?: RNPanResponderLike;
  readonly AccessibilityInfo?: RNAccessibilityInfoLike;
  readonly BackHandler?: RNBackHandlerLike;
  readonly StatusBar?: { readonly currentHeight?: number | null };
}

interface GlobalRuntimeShape {
  readonly navigator?: { readonly product?: string };
  readonly nativeFabricUIManager?: unknown;
  readonly __fbBatchedBridge?: unknown;
  readonly RN$Bridgeless?: unknown;
  readonly __MEET_RN_PRIMITIVES__?: Partial<RNPrimitives>;
  readonly require?: (id: string) => unknown;
}

/**
 * Returns true only when executing inside a real React Native JS runtime
 * (Hermes / JSC / Bridgeless Fabric), and false in Bun / Node / browser tests.
 */
export function isReactNativeRuntime(): boolean {
  const g = globalThis as unknown as GlobalRuntimeShape;
  return Boolean(
    g.navigator?.product === 'ReactNative' ||
      g.nativeFabricUIManager ||
      g.__fbBatchedBridge ||
      g.RN$Bridgeless,
  );
}

// Metro supplies `require` to each module at bundle time; it is never a global.
declare const require: ((id: string) => unknown) | undefined;

/**
 * Loads `react-native` with a literal `require` so Metro can see and bundle it. A computed
 * `require(name)` is invisible to Metro and always misses on device.
 */
function loadReactNative(): Partial<RNPrimitives> | null {
  try {
    return typeof require === 'function'
      ? (require('react-native') as Partial<RNPrimitives>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Dynamically resolves an optional peer module at runtime without forcing
 * static bundler or TypeScript resolution in Node/Bun workspaces.
 */
export function loadOptionalModule<T = Record<string, unknown>>(moduleName: string): T | null {
  try {
    const g = globalThis as unknown as GlobalRuntimeShape;
    const req =
      typeof g.require === 'function'
        ? g.require
        : (Function('return typeof require === "function" ? require : null')() as
            | ((id: string) => unknown)
            | null);
    if (!req) {
      return null;
    }
    return req(moduleName) as T;
  } catch {
    return null;
  }
}

// --- Headless / Fallback Host Primitives (used in Bun/Node tests & SSR) ---

function makeHostPrimitive<TProps extends { readonly children?: ReactNode }>(
  displayName: string,
): ComponentType<TProps> {
  const Comp = (props: TProps) => createElement(displayName, props, props.children);
  Comp.displayName = displayName;
  return Comp;
}

const FallbackView = makeHostPrimitive<RNViewProps>('RNView');
const FallbackText = makeHostPrimitive<RNTextProps>('RNText');

const FallbackPressable: ComponentType<RNPressableProps> = (props) => {
  const resolvedStyle =
    typeof props.style === 'function' ? props.style({ pressed: false }) : props.style;
  const resolvedChildren =
    typeof props.children === 'function' ? props.children({ pressed: false }) : props.children;
  return createElement(
    'RNPressable',
    {
      ...props,
      style: resolvedStyle,
    },
    resolvedChildren,
  );
};
FallbackPressable.displayName = 'RNPressable';

const FallbackScrollView = makeHostPrimitive<RNScrollViewProps>('RNScrollView');
const FallbackTextInput = makeHostPrimitive<RNTextInputProps>('RNTextInput');

const FallbackModal: ComponentType<RNModalProps> = (props) => {
  if (props.visible === false) {
    return null;
  }
  return createElement('RNModal', props, props.children);
};
FallbackModal.displayName = 'RNModal';

const FallbackSafeAreaView = makeHostPrimitive<RNSafeAreaViewProps>('RNSafeAreaView');
const FallbackActivityIndicator: ComponentType<RNActivityIndicatorProps> = (props) =>
  createElement('RNActivityIndicator', props);
FallbackActivityIndicator.displayName = 'RNActivityIndicator';
const FallbackImage: ComponentType<RNImageProps> = (props) => createElement('RNImage', props);
FallbackImage.displayName = 'RNImage';

export const FALLBACK_RN_PRIMITIVES: RNPrimitives = {
  View: FallbackView,
  Text: FallbackText,
  Pressable: FallbackPressable,
  ScrollView: FallbackScrollView,
  TextInput: FallbackTextInput,
  Modal: FallbackModal,
  SafeAreaView: FallbackSafeAreaView,
  ActivityIndicator: FallbackActivityIndicator,
  Image: FallbackImage,
  Platform: { OS: 'unknown' },
};

let registeredPrimitives: RNPrimitives | null = null;
let cachedResolvedPrimitives: RNPrimitives | null = null;

/**
 * Registers host React Native primitives globally (useful if a bundler disables
 * dynamic `require` or a host app injects custom themed primitives).
 */
export function registerRNPrimitives(primitives: Partial<RNPrimitives>): void {
  registeredPrimitives = {
    ...FALLBACK_RN_PRIMITIVES,
    ...primitives,
  };
  cachedResolvedPrimitives = registeredPrimitives;
}

export function resetRNPrimitives(): void {
  registeredPrimitives = null;
  cachedResolvedPrimitives = null;
}

/**
 * Resolves live React Native primitives in RN 0.76+/0.88+ runtimes while falling
 * back cleanly to lightweight host elements in Bun/Node tests.
 */
export function getDefaultRNPrimitives(): RNPrimitives {
  if (registeredPrimitives) {
    return registeredPrimitives;
  }
  if (cachedResolvedPrimitives) {
    return cachedResolvedPrimitives;
  }

  const g = globalThis as unknown as GlobalRuntimeShape;
  if (g.__MEET_RN_PRIMITIVES__) {
    cachedResolvedPrimitives = {
      ...FALLBACK_RN_PRIMITIVES,
      ...g.__MEET_RN_PRIMITIVES__,
    };
    return cachedResolvedPrimitives;
  }

  if (isReactNativeRuntime()) {
    const rn = loadReactNative();
    if (rn && rn.View && rn.Text) {
      cachedResolvedPrimitives = {
        View: rn.View,
        Text: rn.Text,
        Pressable: rn.Pressable ?? FALLBACK_RN_PRIMITIVES.Pressable,
        ScrollView: rn.ScrollView ?? FALLBACK_RN_PRIMITIVES.ScrollView,
        TextInput: rn.TextInput ?? FALLBACK_RN_PRIMITIVES.TextInput,
        Modal: rn.Modal ?? FALLBACK_RN_PRIMITIVES.Modal,
        // Never access `rn.SafeAreaView` (deprecated in React Native 0.88+ and incompatible
        // with react-native-unistyles@3.9.1's Metro wrapper); alias cleanly to `rn.View`.
        SafeAreaView: rn.View,
        ActivityIndicator: rn.ActivityIndicator ?? FALLBACK_RN_PRIMITIVES.ActivityIndicator,
        Image: rn.Image ?? FALLBACK_RN_PRIMITIVES.Image,
        Linking: rn.Linking,
        Platform: rn.Platform ?? { OS: 'unknown' },
        KeyboardAvoidingView: rn.KeyboardAvoidingView,
        Animated: rn.Animated,
        PanResponder: rn.PanResponder,
        AccessibilityInfo: rn.AccessibilityInfo,
        BackHandler: rn.BackHandler,
        StatusBar: rn.StatusBar,
      };
      return cachedResolvedPrimitives;
    }
  }

  return FALLBACK_RN_PRIMITIVES;
}

export const RNPrimitivesContext = createContext<RNPrimitives | null>(null);

export interface RNPrimitivesProviderProps {
  readonly primitives: Partial<RNPrimitives>;
  readonly children?: ReactNode;
}

export function RNPrimitivesProvider({
  primitives,
  children,
}: RNPrimitivesProviderProps): ReactNode {
  const parent = useContext(RNPrimitivesContext) ?? getDefaultRNPrimitives();
  const merged: RNPrimitives = {
    ...parent,
    ...primitives,
  };
  return createElement(RNPrimitivesContext.Provider, { value: merged }, children);
}

export function useRNPrimitives(): RNPrimitives {
  return useContext(RNPrimitivesContext) ?? getDefaultRNPrimitives();
}

export function View(props: RNViewProps): ReactNode {
  const { View: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

export function Text(props: RNTextProps): ReactNode {
  const { Text: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

export function Pressable(props: RNPressableProps): ReactNode {
  const { Pressable: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

export function ScrollView(props: RNScrollViewProps): ReactNode {
  const { ScrollView: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

export function TextInput(props: RNTextInputProps): ReactNode {
  const { TextInput: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

export function Modal(props: RNModalProps): ReactNode {
  const { Modal: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

export function SafeAreaView(props: RNSafeAreaViewProps): ReactNode {
  const { SafeAreaView: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

export function ActivityIndicator(props: RNActivityIndicatorProps): ReactNode {
  const { ActivityIndicator: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

export function Image(props: RNImageProps): ReactNode {
  const { Image: Comp } = useRNPrimitives();
  return createElement(Comp, props);
}

/**
 * Typed StyleSheet.create equivalent that works identically in React Native
 * and Node/Bun test environments without importing Flow-typed `react-native`.
 */
export function createStyleSheet<T extends Record<string, Record<string, unknown>>>(styles: T): T {
  return styles;
}

/**
 * Opens an external URL (e.g. a presigned S3 attachment download URL) via
 * React Native's `Linking.openURL` when available.
 */
export async function openExternalUrl(
  url: string,
  linking?: RNLinkingLike,
): Promise<boolean> {
  const target = linking ?? getDefaultRNPrimitives().Linking;
  if (!target?.openURL) {
    return false;
  }
  await target.openURL(url);
  return true;
}

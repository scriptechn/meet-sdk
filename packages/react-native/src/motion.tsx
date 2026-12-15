import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { View, useRNPrimitives, type RNAnimatedValue, type RNStyle } from './rn-primitives.js';

const SHEET_OPEN_MS = 260;
const SHEET_CLOSE_MS = 180;
const DRAG_DISMISS_DISTANCE = 90;
const DRAG_DISMISS_VELOCITY = 0.8;

const easeOut = (t: number): number => 1 - (1 - t) ** 3;
const easeInOut = (t: number): number => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** `true` once the OS reports Reduce Motion. Assumes motion is allowed until it answers. */
export function useReducedMotion(): boolean {
  const { AccessibilityInfo } = useRNPrimitives();
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let active = true;
    AccessibilityInfo?.isReduceMotionEnabled?.().then(
      (value) => {
        if (active) setReduced(value);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [AccessibilityInfo]);
  return reduced;
}

/** Opacity pulse used by the live recording dot. Static under Reduce Motion. */
export function Pulse({
  style,
  testID,
}: {
  readonly style?: RNStyle;
  readonly testID?: string;
}): ReactNode {
  const { Animated } = useRNPrimitives();
  const reduced = useReducedMotion();
  const [opacity] = useState<RNAnimatedValue | null>(() =>
    Animated ? new Animated.Value(1) : null,
  );

  useEffect(() => {
    if (!Animated || !opacity || reduced) return;
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: 0.3,
          duration: 800,
          easing: easeInOut,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 800,
          easing: easeInOut,
          useNativeDriver: true,
        }),
      ]),
    );
    animation.start();
    return () => {
      animation.stop();
      opacity.setValue(1);
    };
  }, [Animated, opacity, reduced]);

  if (!Animated || !opacity) return <View style={style} testID={testID} />;
  return <Animated.View style={[style, { opacity } as Record<string, unknown>]} testID={testID} />;
}

/** Horizontal progress fill that eases between reported values. */
export function ProgressBar({
  progress,
  trackStyle,
  fillStyle,
  accessibilityLabel,
  testID,
}: {
  /** 0 to 1. */
  readonly progress: number;
  readonly trackStyle?: RNStyle;
  readonly fillStyle?: RNStyle;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}): ReactNode {
  const { Animated } = useRNPrimitives();
  const reduced = useReducedMotion();
  const clamped = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  const percent = Math.round(clamped * 100);
  const [value] = useState<RNAnimatedValue | null>(() =>
    Animated ? new Animated.Value(clamped) : null,
  );

  useEffect(() => {
    if (!Animated || !value) return;
    if (reduced) {
      value.setValue(clamped);
      return;
    }
    const animation = Animated.timing(value, {
      toValue: clamped,
      duration: 220,
      easing: easeOut,
      useNativeDriver: false, // width is a layout property
    });
    animation.start();
    return () => animation.stop();
  }, [Animated, value, clamped, reduced]);

  const fill =
    Animated && value ? (
      <Animated.View
        style={[
          fillStyle,
          { width: value.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) },
        ]}
      />
    ) : (
      <View style={[fillStyle, { width: `${percent}%` }]} />
    );

  return (
    <View
      style={trackStyle}
      testID={testID}
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: percent }}
    >
      {fill}
    </View>
  );
}

export interface SheetMotion {
  /** True while the sheet is open or still animating away. */
  readonly present: boolean;
  readonly scrimStyle: RNStyle;
  readonly cardStyle: RNStyle;
  /** Spread on the grabber/header area to enable drag-to-dismiss. */
  readonly panHandlers: Record<string, unknown>;
}

/**
 * Drives a bottom sheet's slide, scrim fade and drag-to-dismiss on the native driver.
 * Without `Animated` (tests, SSR) the sheet simply follows `visible`.
 */
export function useSheetMotion(
  visible: boolean,
  onClose: () => void,
  travel = 480,
): SheetMotion {
  const { Animated, PanResponder } = useRNPrimitives();
  const reduced = useReducedMotion();
  const [offset] = useState<RNAnimatedValue | null>(() =>
    Animated ? new Animated.Value(visible ? 0 : travel) : null,
  );
  const [closing, setClosing] = useState(false);
  const wasVisible = useRef(visible);
  const latestOnClose = useRef(onClose);
  latestOnClose.current = onClose;

  // Derived during render so the sheet never blanks for a frame between closing and animating.
  const startsClosing = Boolean(Animated) && !reduced && wasVisible.current && !visible;

  useEffect(() => {
    const changed = wasVisible.current !== visible;
    wasVisible.current = visible;
    if (!Animated || !offset) return;
    if (reduced) {
      offset.setValue(visible ? 0 : travel);
      setClosing(false);
      return;
    }
    if (!changed && !visible) return;
    setClosing(!visible);
    const animation = Animated.timing(offset, {
      toValue: visible ? 0 : travel,
      duration: visible ? SHEET_OPEN_MS : SHEET_CLOSE_MS,
      easing: easeOut,
      useNativeDriver: true,
    });
    animation.start(({ finished }) => {
      if (finished && !visible) setClosing(false);
    });
    return () => animation.stop();
  }, [Animated, offset, reduced, travel, visible]);

  const panHandlers = useMemo(() => {
    if (!Animated || !PanResponder || !offset) return {};
    const settle = () =>
      Animated.timing(offset, {
        toValue: 0,
        duration: SHEET_CLOSE_MS,
        easing: easeOut,
        useNativeDriver: true,
      }).start();
    return PanResponder.create({
      onMoveShouldSetPanResponder: (_event, g) => g.dy > 6 && g.dy > Math.abs(g.dx),
      onPanResponderMove: (_event, g) => offset.setValue(Math.max(0, g.dy)),
      onPanResponderRelease: (_event, g) => {
        if (g.dy > DRAG_DISMISS_DISTANCE || g.vy > DRAG_DISMISS_VELOCITY) {
          latestOnClose.current();
        } else {
          settle();
        }
      },
      onPanResponderTerminate: settle,
    }).panHandlers;
  }, [Animated, PanResponder, offset]);

  const animatedStyles = useMemo(() => {
    if (!offset) return { scrimStyle: null, cardStyle: null };
    return {
      scrimStyle: {
        opacity: offset.interpolate({
          inputRange: [0, travel],
          outputRange: [1, 0],
          extrapolate: 'clamp',
        }),
      },
      cardStyle: { transform: [{ translateY: offset }] },
    };
  }, [offset, travel]);

  return { present: visible || closing || startsClosing, panHandlers, ...animatedStyles };
}

/** A view that accepts animated styles when `Animated` is available. */
export function MotionView(props: {
  readonly style?: RNStyle;
  readonly children?: ReactNode;
  readonly pointerEvents?: 'box-none' | 'none' | 'box-only' | 'auto';
  readonly testID?: string;
}): ReactNode {
  const { Animated } = useRNPrimitives();
  const Comp = Animated?.View ?? View;
  return <Comp {...props} />;
}

/** Runs `onBack` for the Android hardware back button while `enabled`. */
export function useHardwareBack(enabled: boolean, onBack: () => void): void {
  const { BackHandler } = useRNPrimitives();
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    if (!enabled || !BackHandler) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      latest.current();
      return true;
    });
    return () => subscription.remove();
  }, [BackHandler, enabled]);
}

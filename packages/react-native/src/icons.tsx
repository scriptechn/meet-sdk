import { type ReactNode } from 'react';
import { View, type RNStyle } from './rn-primitives.js';
import { useMobileMeetTheme } from './theme.js';

/**
 * Built-in glyphs, drawn with plain Views on a 24pt grid so the package needs no SVG or
 * icon-font dependency. Replace any of them through `theme.icons`.
 */
export const MEET_ICON_NAMES = [
  'mic',
  'mic-off',
  'camera',
  'camera-off',
  'waveform',
  'speaker',
  'earpiece',
  'bluetooth',
  'headset',
  'more',
  'end-call',
  'chat',
  'people',
  'record',
  'shield',
  'lock',
  'close',
  'check',
  'plus',
  'send',
  'file',
  'clock',
  'grid',
  'focus',
  'pin',
  'reply',
  'image',
  'signal',
] as const;

export type MeetIconName = (typeof MEET_ICON_NAMES)[number];

export function isMeetIconName(value: string): value is MeetIconName {
  return (MEET_ICON_NAMES as readonly string[]).includes(value);
}

interface Pen {
  /** Filled rectangle. `radius` accepts one value or [top, bottom]. */
  box(x: number, y: number, w: number, h: number, radius?: number | [number, number]): ReactNode;
  /** Stroked rectangle. `open` removes one edge, giving arches and cups. */
  outline(
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number | [number, number],
    open?: 'top' | 'bottom',
  ): ReactNode;
  /** Round-capped line segment. */
  line(x1: number, y1: number, x2: number, y2: number, width?: number): ReactNode;
  /** Right-facing arc, used for sound waves. */
  wave(x: number, y: number, size: number): ReactNode;
  /** Solid wedge whose narrow edge faces left. */
  wedge(x: number, y: number, w: number, h: number, narrow: number): ReactNode;
}

const STROKE = 2;

function createPen(scale: number, color: string): Pen {
  let key = 0;
  const shape = (style: Record<string, unknown>): ReactNode => (
    <View key={key++} style={[{ position: 'absolute' }, style]} />
  );
  const corners = (radius: number | [number, number] = 0): Record<string, number> => {
    const [top, bottom] = typeof radius === 'number' ? [radius, radius] : radius;
    return {
      borderTopLeftRadius: top * scale,
      borderTopRightRadius: top * scale,
      borderBottomLeftRadius: bottom * scale,
      borderBottomRightRadius: bottom * scale,
    };
  };
  const frame = (x: number, y: number, w: number, h: number) => ({
    left: x * scale,
    top: y * scale,
    width: w * scale,
    height: h * scale,
  });

  return {
    box: (x, y, w, h, radius) =>
      shape({ ...frame(x, y, w, h), ...corners(radius), backgroundColor: color }),
    outline: (x, y, w, h, radius, open) =>
      shape({
        ...frame(x, y, w, h),
        ...corners(radius),
        borderColor: color,
        borderWidth: STROKE * scale,
        ...(open === 'top' ? { borderTopWidth: 0 } : {}),
        ...(open === 'bottom' ? { borderBottomWidth: 0 } : {}),
      }),
    line: (x1, y1, x2, y2, width = STROKE) => {
      const length = Math.hypot(x2 - x1, y2 - y1) + width;
      const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
      return shape({
        ...frame((x1 + x2) / 2 - length / 2, (y1 + y2) / 2 - width / 2, length, width),
        borderRadius: (width / 2) * scale,
        backgroundColor: color,
        transform: [{ rotate: `${angle}deg` }],
      });
    },
    wave: (x, y, size) =>
      shape({
        ...frame(x, y, size, size),
        borderRadius: (size / 2) * scale,
        borderWidth: STROKE * scale,
        borderColor: 'transparent',
        borderRightColor: color,
      }),
    wedge: (x, y, w, h, narrow) =>
      shape({
        left: x * scale,
        top: y * scale,
        width: 0,
        height: h * scale,
        borderRightWidth: w * scale,
        borderRightColor: color,
        borderTopWidth: ((h - narrow) / 2) * scale,
        borderTopColor: 'transparent',
        borderBottomWidth: ((h - narrow) / 2) * scale,
        borderBottomColor: 'transparent',
      }),
  };
}

const mic = (p: Pen): ReactNode[] => [
  p.box(9, 2.5, 6, 11.5, 3),
  p.outline(5.5, 10, 13, 8, [0, 6.5], 'top'),
  p.box(11, 17, 2, 3.5),
  p.box(8, 19.8, 8, 2, 1),
];

const camera = (p: Pen): ReactNode[] => [
  p.box(2, 6, 13.5, 12, 3.5),
  p.wedge(16.5, 7, 5.5, 10, 4),
];

const slash = (p: Pen): ReactNode => p.line(4, 3.5, 20, 20.5, 2.2);

const GLYPHS: Readonly<Record<MeetIconName, (pen: Pen) => ReactNode[]>> = {
  mic,
  'mic-off': (p) => [...mic(p), slash(p)],
  camera,
  'camera-off': (p) => [...camera(p), slash(p)],
  waveform: (p) => [
    p.box(2.5, 9, 2.4, 6, 1.2),
    p.box(6.7, 5.5, 2.4, 13, 1.2),
    p.box(10.8, 2.5, 2.4, 19, 1.2),
    p.box(14.9, 6.5, 2.4, 11, 1.2),
    p.box(19.1, 9.5, 2.4, 5, 1.2),
  ],
  speaker: (p) => [
    p.box(2.5, 9, 4.5, 6, [1.2, 1.2]),
    p.wedge(6, 5, 6, 14, 6),
    p.wave(9, 8, 8),
    p.wave(7, 4.5, 15),
  ],
  earpiece: (p) => [p.outline(6.5, 2, 11, 20, 3), p.box(10.25, 5.5, 3.5, 1.6, 0.8)],
  bluetooth: (p) => [
    p.line(12, 3, 12, 21),
    p.line(12, 3, 17, 7.5),
    p.line(17, 7.5, 7, 16.5),
    p.line(7, 7.5, 17, 16.5),
    p.line(17, 16.5, 12, 21),
  ],
  headset: (p) => [
    p.outline(3.5, 3.5, 17, 11.5, [8.5, 0], 'bottom'),
    p.box(2.5, 13, 5, 7.5, 2),
    p.box(16.5, 13, 5, 7.5, 2),
  ],
  more: (p) => [p.box(3, 10, 4, 4, 2), p.box(10, 10, 4, 4, 2), p.box(17, 10, 4, 4, 2)],
  'end-call': (p) => [
    p.box(1.5, 8, 21, 5.5, [5, 0]),
    p.box(1.5, 10, 6.5, 6.5, [0, 2]),
    p.box(16, 10, 6.5, 6.5, [0, 2]),
  ],
  chat: (p) => [p.outline(2.5, 3.5, 19, 14, 4.5), p.line(8, 17, 8, 20.5), p.line(8, 20.5, 12, 17)],
  people: (p) => [
    p.box(5, 4, 7.5, 7.5, 3.75),
    p.box(2, 13, 13.5, 7, [6, 1.5]),
    p.box(15, 5.5, 5.5, 5.5, 2.75),
    p.box(17, 13, 5, 7, [4, 1.5]),
  ],
  record: (p) => [p.outline(2.5, 2.5, 19, 19, 9.5), p.box(7.5, 7.5, 9, 9, 4.5)],
  shield: (p) => [
    p.outline(4, 2.5, 16, 19, [3, 8]),
    p.line(8.6, 11.8, 11, 14.2),
    p.line(11, 14.2, 15.4, 9),
  ],
  lock: (p) => [p.box(4.5, 10, 15, 11, 3), p.outline(7.5, 2.5, 9, 9, [4.5, 0], 'bottom')],
  close: (p) => [p.line(6, 6, 18, 18, 2.4), p.line(18, 6, 6, 18, 2.4)],
  check: (p) => [p.line(5, 12.5, 10, 17.5, 2.6), p.line(10, 17.5, 19.5, 7, 2.6)],
  plus: (p) => [p.line(12, 5, 12, 19, 2.4), p.line(5, 12, 19, 12, 2.4)],
  send: (p) => [
    p.line(12, 5, 12, 19.5, 2.6),
    p.line(12, 5, 6, 11, 2.6),
    p.line(12, 5, 18, 11, 2.6),
  ],
  file: (p) => [
    p.outline(4.5, 2.5, 15, 19, 3),
    p.line(8.5, 9, 15.5, 9, 1.8),
    p.line(8.5, 13, 15.5, 13, 1.8),
    p.line(8.5, 17, 12.5, 17, 1.8),
  ],
  clock: (p) => [p.outline(2.5, 2.5, 19, 19, 9.5), p.line(12, 7.5, 12, 12), p.line(12, 12, 15, 14)],
  grid: (p) => [
    p.outline(3, 3, 7.5, 7.5, 2),
    p.outline(13.5, 3, 7.5, 7.5, 2),
    p.outline(3, 13.5, 7.5, 7.5, 2),
    p.outline(13.5, 13.5, 7.5, 7.5, 2),
  ],
  focus: (p) => [
    p.outline(2.5, 3, 19, 12, 2.5),
    p.box(3, 17, 8, 4, 1.5),
    p.box(13, 17, 8, 4, 1.5),
  ],
  pin: (p) => [
    p.box(7.5, 3, 9, 2.4, 1.2),
    p.box(9, 5, 6, 6.5, 1),
    p.box(6, 11.5, 12, 2.4, 1.2),
    p.line(12, 14, 12, 21, 2),
  ],
  reply: (p) => [
    p.line(9, 6, 4.5, 10.5, 2.2),
    p.line(4.5, 10.5, 9, 15, 2.2),
    p.line(5.5, 10.5, 15, 10.5, 2.2),
    p.line(15, 10.5, 19.5, 15, 2.2),
    p.line(19.5, 15, 19.5, 18.5, 2.2),
  ],
  image: (p) => [
    p.outline(3, 4, 18, 16, 3),
    p.box(7, 8, 3, 3, 1.5),
    p.line(5.5, 17, 10.5, 12, 2),
    p.line(10.5, 12, 14, 15.5, 2),
    p.line(13.5, 15, 16, 12.5, 2),
    p.line(16, 12.5, 19, 16.5, 2),
  ],
  signal: (p) => [
    p.box(3.5, 15, 3.5, 5.5, 1.5),
    p.box(10.25, 10.5, 3.5, 10, 1.5),
    p.box(17, 5, 3.5, 15.5, 1.5),
  ],
};

export interface MeetIconProps {
  readonly name: MeetIconName;
  readonly size?: number;
  readonly color: string;
  readonly style?: RNStyle;
}

/** Decorative glyph. The enclosing control supplies the accessible name. */
export function MeetIcon({ name, size = 22, color, style }: MeetIconProps): ReactNode {
  const { icons } = useMobileMeetTheme();
  const Override = icons?.[name];
  if (Override) return <Override size={size} color={color} />;
  return (
    <View
      pointerEvents="none"
      // Glyph coordinates are physical, so right-to-left layouts must not mirror them.
      style={[{ width: size, height: size, direction: 'ltr' }, style]}
    >
      {GLYPHS[name](createPen(size / 24, color))}
    </View>
  );
}

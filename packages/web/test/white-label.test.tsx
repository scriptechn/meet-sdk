import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MeetClient,
  type MediaStreamLike,
  type MeetClientState,
  type SignalingTransport,
} from '@scriptechn/meet-client-core';
import {
  ALL_PERMISSIONS,
  type ChatMessage,
  type ParticipantSnapshot,
} from '@scriptechn/meet-protocol';
import { ALL_SLOT_IDS, type MeetingPlugin, type ResolvedToolbarItem } from '@scriptechn/meet-react-core';
import { resolveShortcut } from '../src/hooks/use-shortcuts.js';
import {
  MeetingScreen,
  clinicalLightTheme,
  createMeetTheme,
  defaultMeetLabels,
  formatMeetLabel,
  getContrastRatio,
  getMeetThemeVars,
  meetDarkTheme,
  meetLightTheme,
  type MeetTheme,
  type MeetingScreenProps,
} from '../src/index.js';
import { groupMessages } from '../src/plugins/chat-plugin.js';
import { computeGridTileSize, resolveStageLayout } from '../src/stage-layout.js';
import { fitToolbarItems } from '../src/toolbar-fit.js';

const SRC = join(import.meta.dir, '../src');
const css = readFileSync(join(SRC, 'styles.css'), 'utf8');
const PRESETS = [meetDarkTheme, meetLightTheme, clinicalLightTheme];

const transport: SignalingTransport = {
  state: 'connected',
  async connect() {},
  async request<T>() {
    return {} as T;
  },
  onEvent: () => () => {},
  onStateChange: () => () => {},
  close() {},
};

function person(peerId: string, displayName: string): ParticipantSnapshot {
  return {
    peerId,
    displayName,
    participantId: `user-${peerId}`,
    permissions: [...ALL_PERMISSIONS],
    joinedAt: 1700000000000,
  };
}

function render(state: Partial<MeetClientState>, props: Partial<MeetingScreenProps> = {}): string {
  const client = new MeetClient({ transport, heartbeatIntervalMs: 0, enableEncryption: false });
  client.store.setState((prev) => ({ ...prev, ...state }));
  return renderToStaticMarkup(
    <MeetingScreen client={client} title="Weekly sync" {...(props as object)} />,
  );
}

function inCall(count: number, extra: Partial<MeetClientState> = {}): Partial<MeetClientState> {
  const people = Array.from({ length: count }, (_, i) => person(`p${i}`, `Person ${i}`));
  return {
    connectionState: 'connected',
    me: people[0],
    participants: Object.fromEntries(people.map((p) => [p.peerId, p])),
    ...extra,
  };
}

const stream = (id: string): MediaStreamLike => ({
  id,
  getTracks: () => [],
  getAudioTracks: () => [],
  getVideoTracks: () => [],
});

describe('theme', () => {
  test('stylesheet defaults are exactly meetDarkTheme', () => {
    const block = /:where\([\s\S]*?\)\s*\{([^}]*)\}/.exec(css)![1]!;
    const declared = Object.fromEntries(
      [...block.matchAll(/(--meet-[a-z-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]),
    );
    expect(declared).toEqual(getMeetThemeVars(meetDarkTheme));
  });

  test('every var(--meet-*) without a fallback is a theme token or declared in the stylesheet', () => {
    const declared = new Set([...css.matchAll(/(--meet-[a-z-]+):/g)].map((m) => m[1]));
    const used = [...css.matchAll(/var\((--meet-[a-z-]+)\)/g)].map((m) => m[1]!);
    expect([...new Set(used)].filter((name) => !declared.has(name))).toEqual([]);
  });

  test('never styles the host page', () => {
    const selectors = css
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@keyframes [\w-]+\s*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, '')
      .match(/[^{};]+(?=\{)/g)!
      .map((selector) => selector.trim())
      .filter((selector) => !selector.startsWith('@'));
    expect(selectors.length).toBeGreaterThan(100);
    expect(selectors.filter((s) => !s.split(/,(?![^(]*\))/).every((part) => part.includes('.meet-')))).toEqual([]);
  });

  test.each(PRESETS.map((t) => [t.name, t] as const))('%s meets WCAG AA text contrast', (_, t) => {
    const k = t.tokens;
    const pairs: ReadonlyArray<readonly [string, string, string]> = [
      ['text on bg', k.text, k.bg],
      ['text on surface', k.text, k.surface],
      ['muted on bg', k.textMuted, k.bg],
      ['muted on surface', k.textMuted, k.surface],
      ['primary button', k.accentContrast, k.accentStrong],
      ['primary button hover', k.accentContrast, k.accentHover],
      ['accent text', k.accentText, k.surface],
      ['leave button', k.dangerContrast, k.danger],
      ['danger text', k.dangerText, k.surface],
    ];
    const failures = pairs
      .map(([label, fg, bg]) => [label, getContrastRatio(fg, bg)] as const)
      .filter(([, ratio]) => ratio === null || ratio < 4.5);
    expect(failures).toEqual([]);
  });

  test('the clinical preset keeps its teal accent', () => {
    expect(clinicalLightTheme.tokens.accent.toLowerCase()).toBe('#0d9488');
    expect(clinicalLightTheme.colorScheme).toBe('light');
  });

  test.each(['#e11d48', '#facc15', '#ffffff', '#0a0a0a', '#22d3ee'])(
    'createMeetTheme derives a readable button from accent %s',
    (accent) => {
      for (const base of PRESETS) {
        const { tokens } = createMeetTheme({ base, tokens: { accent } });
        expect(tokens.accent).toBe(accent);
        expect(getContrastRatio(tokens.accentContrast, tokens.accentStrong)!).toBeGreaterThanOrEqual(4.5);
        expect(getContrastRatio(tokens.accentText, tokens.surface)!).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  test('explicit tokens win over derived ones and the base is left alone', () => {
    const before = JSON.stringify(meetLightTheme);
    const t = createMeetTheme({
      base: meetLightTheme,
      name: 'acme',
      tokens: { accent: '#e11d48', accentText: '#123456' },
    });
    expect(t.name).toBe('acme');
    expect(t.colorScheme).toBe('light');
    expect(t.tokens.accentText).toBe('#123456');
    expect(t.tokens.bg).toBe(meetLightTheme.tokens.bg);
    expect(JSON.stringify(meetLightTheme)).toBe(before);
  });
});

describe('white-labelling', () => {
  const acme: MeetTheme = createMeetTheme({ name: 'acme', tokens: { accent: '#e11d48' } });

  test('theme, brand, labels and dir reach the rendered root', () => {
    const html = render(
      { connectionState: 'prejoin' },
      {
        theme: acme,
        brand: { name: 'Acme Rooms', logo: <i data-acme-logo /> },
        labels: { join: 'Step inside' },
        dir: 'rtl',
        onJoin: () => {},
      },
    );
    const root = /<div[^>]*class="meet-root[^>]*>/.exec(html)![0];
    expect(root).toContain('--meet-accent:#e11d48');
    expect(root).toContain('dir="rtl"');
    expect(html).toContain('data-acme-logo');
    expect(html).toContain('Acme Rooms');
    expect(html).toContain('Step inside');
  });

  test('without a theme prop nothing is inlined, so host CSS overrides keep working', () => {
    const root = /<div[^>]*class="meet-root[^>]*>/.exec(render({ connectionState: 'prejoin' }))![0];
    expect(root).not.toContain('--meet-accent');
  });

  test('showPoweredBy is opt-in', () => {
    const ended: Partial<MeetClientState> = { connectionState: 'ended', endedReason: 'user_left' };
    const credit = formatMeetLabel(defaultMeetLabels.poweredBy, { brand: 'Acme Rooms' });
    expect(render(ended, { brand: { name: 'Acme Rooms' } })).not.toContain(credit);
    expect(render(ended, { brand: { name: 'Acme Rooms', showPoweredBy: true } })).toContain(credit);
  });

  test('the SDK source carries no brand, clinical copy or emoji', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) =>
      /\.tsx?$/.test(f),
    );
    for (const file of files) {
      // Comments may mention use cases and package names are unavoidable; only shipped strings count
      const code = readFileSync(join(SRC, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|\s)\/\/.*$/gm, '')
        .replace(/@scriptechn\/[a-z-]+/g, '');
      expect(`${file}: ${/pulsecare|scriptech|telemed|patient|doctor|clinic(?!al-?light)/i.exec(code)?.[0]}`).toBe(
        `${file}: undefined`,
      );
      expect(`${file}: ${/\p{Extended_Pictographic}/u.exec(code)?.[0]}`).toBe(`${file}: undefined`);
    }
  });

  test('formatMeetLabel fills placeholders in any order and leaves unknown ones visible', () => {
    expect(formatMeetLabel('{b} then {a}', { a: 1, b: 'x' })).toBe('x then 1');
    expect(formatMeetLabel('{oops}', {})).toBe('{oops}');
  });
});

describe('stage layouts', () => {
  const tile = (isLocal: boolean, isScreenShare = false) => ({ isLocal, isScreenShare });

  test('resolveStageLayout', () => {
    expect(resolveStageLayout([])).toBe('empty');
    expect(resolveStageLayout([tile(true)])).toBe('solo');
    expect(resolveStageLayout([tile(true), tile(false)])).toBe('duo');
    expect(resolveStageLayout([tile(false), tile(false)])).toBe('grid');
    expect(resolveStageLayout([tile(true), tile(false), tile(false)])).toBe('grid');
    expect(resolveStageLayout([tile(true), tile(false, true)])).toBe('spotlight');
  });

  test('computeGridTileSize always fits the container and adapts to its shape', () => {
    for (const [w, h] of [[1440, 760], [390, 680], [700, 700], [2560, 1200]] as const) {
      for (let n = 1; n <= 25; n += 1) {
        const t = computeGridTileSize(w, h, n)!;
        const rows = Math.ceil(n / t.columns);
        expect(t.columns * t.width + (t.columns - 1) * 12).toBeLessThanOrEqual(w);
        expect(rows * t.height + (rows - 1) * 12).toBeLessThanOrEqual(h);
      }
    }
    expect(computeGridTileSize(1440, 760, 4)!.columns).toBe(2);
    expect(computeGridTileSize(390, 680, 3)!.columns).toBe(1);
    expect(computeGridTileSize(0, 500, 3)).toBeNull();
  });

  test.each([
    [1, 'solo'],
    [2, 'duo'],
    [3, 'grid'],
  ] as const)('%i in the call renders %s', (count, layout) => {
    expect(render(inCall(count))).toContain(`data-stage-layout="${layout}"`);
  });

  test('a shared screen takes the spotlight and announces itself until a frame arrives', () => {
    const base = new MeetClient({ transport, heartbeatIntervalMs: 0 }).getSnapshot();
    const html = render(
      inCall(2, {
        screenSharing: true,
        localStreams: { ...base.localStreams, screen: stream('screen') },
      }),
    );
    expect(html).toContain('data-stage-layout="spotlight"');
    expect(html).toContain('data-screen-share="true"');
    expect(html).toContain(defaultMeetLabels.screenStarting);
  });
});

describe('plugin slots', () => {
  const mark = (slot: string) => [{ id: slot, component: () => <b data-mark={slot} /> }];
  const SLOTS: Record<string, readonly string[]> = {
    prejoin: ['prejoin.content'],
    lobby: ['lobby.content'],
    connected: [
      'header.start',
      'header.center',
      'header.end',
      'banner.top',
      'stage.source',
      'stage.overlay',
      'tile.badge',
      'tile.overlay',
      'tile.menu',
      'floating',
    ],
    ended: ['postcall'],
  };
  const slots = Object.fromEntries(
    Object.values(SLOTS)
      .flat()
      .map((slot) => [slot, mark(slot)]),
  ) as MeetingPlugin['slots'];

  test('all 13 slots render, each on its own screen', () => {
    expect(Object.values(SLOTS).flat().sort()).toEqual([...ALL_SLOT_IDS].sort());
    expect(ALL_SLOT_IDS).toHaveLength(13);
    for (const [connectionState, names] of Object.entries(SLOTS)) {
      const html = render(
        { ...inCall(2), connectionState: connectionState as MeetClientState['connectionState'] },
        { plugins: [{ id: 'probe', slots }] },
      );
      for (const name of names) expect(html).toContain(`data-mark="${name}"`);
    }
  });
});

describe('controls', () => {
  test('resolveShortcut ignores typing, modifiers and key repeat', () => {
    expect(resolveShortcut({ key: 'm' })).toBe('mic');
    expect(resolveShortcut({ key: 'V' })).toBe('camera');
    expect(resolveShortcut({ key: 'c' })).toBe('chat');
    expect(resolveShortcut({ key: 'p' })).toBe('participants');
    expect(resolveShortcut({ key: 'x' })).toBeNull();
    for (const tagName of ['INPUT', 'textarea', 'SELECT']) {
      expect(resolveShortcut({ key: 'm', target: { tagName } })).toBeNull();
    }
    expect(
      resolveShortcut({ key: 'm', target: { tagName: 'DIV', isContentEditable: true } }),
    ).toBeNull();
    expect(resolveShortcut({ key: 'm', target: { tagName: 'BUTTON' } })).toBe('mic');
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey', 'repeat', 'defaultPrevented']) {
      expect(resolveShortcut({ key: 'c', [modifier]: true })).toBeNull();
    }
  });

  test('shortcuts work on non-Latin layouts and follow the letter on AZERTY', () => {
    expect(resolveShortcut({ key: 'ة', code: 'KeyM' })).toBe('mic');
    expect(resolveShortcut({ key: ',', code: 'KeyM' })).toBe('mic');
    expect(resolveShortcut({ key: 'm', code: 'Semicolon' })).toBe('mic');
  });

  test('toolbar items fold into the overflow menu from the end, never disappearing', () => {
    const items = Array.from({ length: 8 }, (_, i) => ({
      id: `i${i}`,
      label: `Item ${i}`,
      icon: 'chat',
    })) as unknown as ResolvedToolbarItem[];
    expect(fitToolbarItems(items, null, true).folded).toEqual([]);
    expect(fitToolbarItems(items, 1440, true).folded).toEqual([]);
    let previous = 0;
    for (let width = 320; width <= 1440; width += 40) {
      const { visible, folded } = fitToolbarItems(items, width, false);
      expect([...visible, ...folded]).toEqual(items);
      if (width >= 560) {
        expect(visible.length).toBeGreaterThanOrEqual(previous);
        previous = visible.length;
      }
    }
    expect(fitToolbarItems(items, 320, true).folded.length).toBeGreaterThan(0);
    // A wider control in the leave button's place takes its room from the items
    const shown = (leaveWidth?: number) => fitToolbarItems(items, 480, false, leaveWidth).visible.length;
    expect(shown(44)).toBe(shown());
    expect(shown(144)).toBe(shown() - 2);
  });
});

describe('chat grouping', () => {
  const message = (senderPeerId: string, createdAt: number) =>
    ({ messageId: `${senderPeerId}-${createdAt}`, senderPeerId, createdAt }) as ChatMessage;

  test('groups consecutive messages by sender and breaks on sender change or a long pause', () => {
    const groups = groupMessages([
      message('a', 0),
      message('a', 1_000),
      message('b', 2_000),
      message('a', 3_000),
      message('a', 3_600_000),
    ]);
    expect(groups.map((g) => g.length)).toEqual([2, 1, 1, 1]);
    expect(groupMessages([])).toEqual([]);
  });
});

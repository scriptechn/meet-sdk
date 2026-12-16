import { useContext, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import {
  MeetingInternalContext,
  PluginComponentRenderer,
  PluginErrorBoundary,
  useNetworkQuality,
  type MeetingPluginContext,
  type PluginErrorFallback,
  type PluginErrorFallbackProps,
  type ResolvedPanel,
  type ResolvedToolbarItem,
} from '@scriptechn/meet-react-core';
import { MeetIcon } from '../icons.js';
import {
  Pressable,
  ScrollView,
  Text,
  View,
  type RNScrollViewHandle,
} from '../rn-primitives.js';
import {
  createThemedStyles,
  useMobileMeetTheme,
  type MobileMeetLabels,
} from '../theme.js';
import { ActionButton, Badge, PluginGlyph, SheetFrame, SwitchTrack, formatBadge } from '../ui.js';

export type MobilePanelPresentation = 'bottom-sheet' | 'full-drawer';

/** Built-in plugins tag their panels so titles follow the active theme's labels. */
export interface LocalizedByLabel {
  readonly labelKey?: 'chatTitle' | 'participantsTitle' | 'recordingTitle';
}

export function resolvePluginLabel(
  item: { readonly title?: string; readonly label?: string } & LocalizedByLabel,
  labels: MobileMeetLabels,
): string {
  return item.labelKey ? labels[item.labelKey] : (item.title ?? item.label ?? '');
}

/**
 * `PluginErrorBoundary` calls function fallbacks directly from a class render, where hooks are
 * illegal, so this hands off to a real component.
 */
export function renderDefaultPluginError(props: PluginErrorFallbackProps): ReactNode {
  return <PluginErrorCard {...props} />;
}

function PluginErrorCard({ pluginId, error, reset }: PluginErrorFallbackProps): ReactNode {
  const styles = useStyles();
  const { labels } = useMobileMeetTheme();
  return (
    <View style={styles.errorCard} testID={`plugin-error-fallback-${pluginId}`}>
      <Text style={styles.errorTitle}>{labels.pluginUnavailable}</Text>
      <Text style={styles.errorMessage} numberOfLines={2}>
        {error.message}
      </Text>
      <View style={styles.errorAction}>
        <ActionButton
          compact
          tone="danger-soft"
          label={labels.retry}
          onPress={reset}
          testID={`plugin-error-retry-${pluginId}`}
        />
      </View>
    </View>
  );
}

export interface MobilePanelSheetProps {
  readonly mountedPanels: readonly ResolvedPanel[];
  readonly activePanel: ResolvedPanel | null;
  /** All available panels. Two or more enable the tab switcher under the sheet title. */
  readonly panels?: readonly ResolvedPanel[];
  readonly ctx: MeetingPluginContext;
  readonly onClose: () => void;
  readonly presentation?: MobilePanelPresentation;
  readonly bottomInset?: number;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly fallback?: PluginErrorFallback;
  readonly testID?: string;
}

function PanelTabs({
  panels,
  onSelect,
}: {
  readonly panels: readonly ResolvedPanel[];
  readonly onSelect: (panelId: string) => void;
}): ReactNode {
  const styles = useStyles();
  const { labels, rtl } = useMobileMeetTheme();
  const scrollRef = useRef<RNScrollViewHandle | null>(null);
  const offsets = useRef(new Map<string, number>());
  const activeId = panels.find((panel) => panel.isActive)?.id;

  // Offsets run the other way in RTL on some platforms, so leave the position alone there.
  const reveal = (panelId: string | undefined, animated: boolean) => {
    const x = panelId === undefined ? undefined : offsets.current.get(panelId);
    if (x === undefined || rtl) return;
    scrollRef.current?.scrollTo?.({ x: Math.max(0, x - 60), animated });
  };
  useEffect(() => reveal(activeId, true), [activeId]);

  return (
    <ScrollView
      ref={scrollRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.tabs}
      contentContainerStyle={styles.tabsContent}
      testID="mobile-panel-tabs"
    >
      {panels.map((panel) => {
        const label = resolvePluginLabel(panel, labels);
        return (
          <Pressable
            key={`${panel.pluginId}:${panel.id}`}
            onLayout={(event) => {
              offsets.current.set(panel.id, event.nativeEvent.layout.x);
              if (panel.isActive) reveal(panel.id, false);
            }}
            onPress={() => onSelect(panel.id)}
            testID={`mobile-panel-tab-${panel.id}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: panel.isActive }}
            accessibilityLabel={label}
            hitSlop={4}
            style={[styles.tab, panel.isActive && styles.tabActive]}
          >
            <Text style={[styles.tabText, panel.isActive && styles.tabTextActive]}>{label}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/**
 * Mobile `panel.side` host rendered as a bottom sheet or near full-height drawer.
 *
 * Every entry of `mountedPanels` stays mounted inside one stable parent, so panels declared
 * with `keepMounted: true` (prescription drafts, notes, chat) never lose component state when
 * the sheet collapses or the user switches tabs.
 */
export function MobilePanelSheet({
  mountedPanels,
  activePanel,
  panels,
  ctx,
  onClose,
  presentation = 'bottom-sheet',
  bottomInset,
  onPluginError,
  fallback = renderDefaultPluginError,
  testID = 'mobile-panel-sheet',
}: MobilePanelSheetProps): ReactNode {
  const styles = useStyles();
  const { labels } = useMobileMeetTheme();

  return (
    <SheetFrame
      host="persistent"
      visible={activePanel !== null}
      onClose={onClose}
      title={activePanel ? resolvePluginLabel(activePanel, labels) : ''}
      titleTestID="mobile-panel-active-title"
      closeTestID="mobile-panel-close-btn"
      backdropTestID="mobile-panel-backdrop"
      testID={testID}
      fixedHeight
      fullHeight={presentation === 'full-drawer'}
      bottomInset={bottomInset}
      headerAccessory={
        activePanel && panels && panels.length > 1 ? (
          <PanelTabs panels={panels} onSelect={ctx.commands.openPanel} />
        ) : null
      }
    >
      <View style={styles.panelArea}>
        {mountedPanels.map((panel) => {
          const PanelComponent = panel.component;
          return (
            <View
              key={`${panel.pluginId}:${panel.id}`}
              testID={
                panel.isActive
                  ? `mobile-panel-active-${panel.id}`
                  : `mobile-panel-hidden-${panel.id}`
              }
              pointerEvents={panel.isActive ? 'auto' : 'none'}
              style={[styles.panelBody, !panel.isActive && styles.hidden]}
            >
              <PluginErrorBoundary
                pluginId={panel.pluginId}
                surface={`panel:${panel.id}`}
                fallback={fallback}
                onError={onPluginError}
              >
                <PluginComponentRenderer
                  component={PanelComponent}
                  pluginId={panel.pluginId}
                  panelId={panel.id}
                  fallbackCtx={ctx}
                />
              </PluginErrorBoundary>
            </View>
          );
        })}
      </View>
    </SheetFrame>
  );
}

export interface MobileOverflowSheetProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly items: readonly ResolvedToolbarItem[];
  readonly panels: readonly ResolvedPanel[];
  readonly ctx: MeetingPluginContext;
  readonly onOpenAudioSheet: () => void;
  readonly inline?: boolean;
  readonly bottomInset?: number;
  readonly testID?: string;
}

interface ToolRowProps {
  readonly label: string;
  readonly glyph: ReactNode;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly badge?: ResolvedPanel['badgeValue'];
  readonly onPress: () => void;
  readonly testID: string;
}

function ToolRow({
  label,
  glyph,
  active = false,
  disabled = false,
  badge,
  onPress,
  testID,
}: ToolRowProps): ReactNode {
  const styles = useStyles();
  const badgeText = formatBadge(badge);
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={badgeText ? `${label}, ${badgeText}` : label}
      accessibilityState={{ selected: active, disabled }}
      style={({ pressed }) => [
        styles.toolRow,
        pressed && styles.toolRowPressed,
        disabled && styles.toolRowDisabled,
      ]}
    >
      <View style={[styles.toolGlyph, active && styles.toolGlyphActive]}>{glyph}</View>
      <Text style={styles.toolLabel} numberOfLines={1}>
        {label}
      </Text>
      <Badge value={badge} />
    </Pressable>
  );
}

function DataSaverSwitchRow({
  lowDataMode,
  ctx,
}: {
  readonly lowDataMode: boolean;
  readonly ctx: MeetingPluginContext;
}): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const [pending, setPending] = useState(false);

  const handleToggle = () => {
    if (pending) return;
    setPending(true);
    void ctx.commands
      .setLowDataMode(!lowDataMode)
      .catch(() => undefined)
      .finally(() => setPending(false));
  };

  return (
    <Pressable
      disabled={pending}
      onPress={handleToggle}
      testID="mobile-overflow-low-data-toggle"
      accessibilityRole="switch"
      accessibilityLabel={labels.lowDataMode}
      accessibilityHint={labels.lowDataModeHint}
      accessibilityState={{ checked: lowDataMode, busy: pending }}
      style={({ pressed }) => [
        styles.toolRow,
        pressed && styles.toolRowPressed,
        pending && styles.toolRowDisabled,
      ]}
    >
      <View style={[styles.toolGlyph, lowDataMode && styles.toolGlyphWarn]}>
        <MeetIcon
          name="signal"
          size={20}
          color={lowDataMode ? tokens.colors.warningText : tokens.colors.text}
        />
      </View>
      <View style={styles.toolCopy}>
        <Text style={styles.toolLabel} numberOfLines={1}>
          {labels.lowDataMode}
        </Text>
        <Text style={styles.toolSublabel} numberOfLines={2}>
          {labels.lowDataModeHint}
        </Text>
      </View>
      <SwitchTrack on={lowDataMode} />
    </Pressable>
  );
}

function ReactiveDataSaverRow({ ctx }: { readonly ctx: MeetingPluginContext }): ReactNode {
  const { lowDataMode } = useNetworkQuality();
  return <DataSaverSwitchRow lowDataMode={lowDataMode} ctx={ctx} />;
}

function DataSaverOverflowRow({ ctx }: { readonly ctx: MeetingPluginContext }): ReactNode {
  const internal = useContext(MeetingInternalContext);
  if (internal) {
    return <ReactiveDataSaverRow ctx={ctx} />;
  }
  return <DataSaverSwitchRow lowDataMode={Boolean(ctx.state.networkQuality?.lowDataMode)} ctx={ctx} />;
}

/**
 * Sheet listing `overflow` toolbar actions (Chat, People, Recording and host plugins), any
 * panels without a toolbar button of their own, Data Saver toggle, and a shortcut to audio settings.
 */
export function MobileOverflowSheet({
  visible,
  onClose,
  items,
  panels,
  ctx,
  onOpenAudioSheet,
  inline = false,
  bottomInset,
  testID = 'mobile-overflow-sheet',
}: MobileOverflowSheetProps): ReactNode {
  const styles = useStyles();
  const { tokens, labels } = useMobileMeetTheme();
  const { colors } = tokens;

  const extraPanels = panels.filter(
    (panel) => !items.some((item) => item.id === `${panel.id}-toggle` || item.id === panel.id),
  );
  const glyphColor = (active: boolean) => (active ? colors.accentText : colors.text);

  return (
    <SheetFrame
      host={inline ? 'inline' : 'modal'}
      visible={visible}
      onClose={onClose}
      title={labels.toolsTitle}
      closeTestID="mobile-overflow-close-btn"
      testID={testID}
      bottomInset={bottomInset}
    >
      <ScrollView style={styles.toolScroll} showsVerticalScrollIndicator={false}>
        {items.map((item) => {
          const label = resolvePluginLabel(item, labels);
          return (
            <ToolRow
              key={`${item.pluginId}:${item.id}`}
              label={label}
              active={item.isActive}
              disabled={item.isDisabled}
              badge={item.badgeValue}
              glyph={
                <PluginGlyph icon={item.icon} label={label} color={glyphColor(item.isActive)} />
              }
              onPress={() => {
                onClose();
                void item.onPress(ctx);
              }}
              testID={`mobile-overflow-item-${item.id}`}
            />
          );
        })}

        {extraPanels.map((panel) => {
          const label = resolvePluginLabel(panel, labels);
          return (
            <ToolRow
              key={`panel:${panel.pluginId}:${panel.id}`}
              label={label}
              active={panel.isActive}
              badge={panel.badgeValue}
              glyph={
                <PluginGlyph icon={panel.icon} label={label} color={glyphColor(panel.isActive)} />
              }
              onPress={() => {
                onClose();
                ctx.commands.openPanel(panel.id);
              }}
              testID={`mobile-overflow-panel-${panel.id}`}
            />
          );
        })}

        <DataSaverOverflowRow ctx={ctx} />

        <ToolRow
          label={labels.audioSettings}
          glyph={<MeetIcon name="speaker" size={20} color={colors.text} />}
          onPress={() => {
            onClose();
            onOpenAudioSheet();
          }}
          testID="mobile-overflow-audio-settings"
        />
      </ScrollView>
    </SheetFrame>
  );
}

const useStyles = createThemedStyles(({ colors, radii, typography }) => ({
  hidden: { display: 'none' },

  errorCard: {
    backgroundColor: colors.dangerSoft,
    borderRadius: radii.medium,
    padding: 14,
    gap: 4,
  },
  errorTitle: { ...typography.label, color: colors.dangerText },
  errorMessage: { ...typography.footnote, color: colors.dangerText },
  errorAction: { flexDirection: 'row', marginTop: 6 },

  panelArea: { flex: 1 },
  panelBody: { flex: 1 },

  tabs: { flexGrow: 0, marginHorizontal: -20, marginBottom: 14 },
  tabsContent: { flexDirection: 'row', gap: 8, paddingHorizontal: 20 },
  tab: {
    minHeight: 36,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceMuted,
  },
  tabActive: { backgroundColor: colors.accentSoft },
  tabText: { ...typography.label, color: colors.textMuted },
  tabTextActive: { color: colors.accentText },

  toolScroll: { flexGrow: 0, marginHorizontal: -8 },
  toolRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    minHeight: 60,
    paddingHorizontal: 8,
    borderRadius: radii.medium,
  },
  toolRowPressed: { backgroundColor: colors.surfaceMuted },
  toolRowDisabled: { opacity: 0.45 },
  toolGlyph: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: colors.surfaceMuted,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolGlyphActive: { backgroundColor: colors.accentSoft },
  toolGlyphWarn: { backgroundColor: colors.warningSoft },
  toolCopy: { flex: 1, gap: 2 },
  toolLabel: { ...typography.headline, fontWeight: '500', color: colors.text, flex: 1 },
  toolSublabel: { ...typography.caption, color: colors.textMuted },
}));

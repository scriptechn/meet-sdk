import {
  useCallback,
  useRef,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import {
  PluginComponentRenderer,
  PluginErrorBoundary,
  usePluginContext,
  usePluginRegistry,
  type PluginComponentProps,
  type ResolvedToolbarItem,
} from '@scriptechn/meet-react-core';
import { useDismissable } from '../hooks/use-dismissable.js';
import { useElementSize } from '../hooks/use-element-size.js';
import type { MeetLabels } from '../theme.js';
import { COMPACT_DOCK_WIDTH, fitToolbarItems } from '../toolbar-fit.js';
import { cx } from '../utils.js';
import { Badge } from './Badge.js';
import { builtInTitle } from './built-in-labels.js';
import { DeviceMenu, type DeviceKind } from './DeviceMenu.js';
import {
  ChevronUpIcon,
  MEET_ICONS,
  MaximizeIcon,
  MicIcon,
  MicOffIcon,
  MinimizeIcon,
  MoreVerticalIcon,
  PhoneOffIcon,
  ScreenShareIcon,
  VideoIcon,
  VideoOffIcon,
} from './Icons.js';
import { useMeetLabels } from './MeetUi.js';
import { DataSaverMenuItem } from './NetworkQualityBadge.js';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';

type PluginErrorHandler = (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
type OpenMenu = 'audio' | 'video' | 'more' | 'leave' | null;

const SHORTCUT_HINT: Readonly<Record<string, string>> = {
  'builtin:chat': 'C',
  'builtin:participants': 'P',
};

function itemLabel(item: ResolvedToolbarItem, labels: MeetLabels): string {
  if (item.pluginId === 'builtin:recording' && item.isActive) return labels.stopRecording;
  return builtInTitle(item.pluginId, item.label, labels);
}

function ItemIcon({ item }: { readonly item: ResolvedToolbarItem }): ReactNode {
  const ctx = usePluginContext();
  if (typeof item.icon === 'string') {
    const Icon = MEET_ICONS[item.icon];
    return Icon ? <Icon /> : null;
  }
  if (!item.icon) return null;
  const IconComponent = item.icon as ComponentType<PluginComponentProps>;
  return (
    <PluginErrorBoundary pluginId={item.pluginId} surface={`toolbar-icon:${item.id}`} fallback={null}>
      <PluginComponentRenderer component={IconComponent} pluginId={item.pluginId} fallbackCtx={ctx} />
    </PluginErrorBoundary>
  );
}

const hasIcon = (item: ResolvedToolbarItem) =>
  typeof item.icon === 'string' ? item.icon in MEET_ICONS : Boolean(item.icon);

function Tooltip({ text, shortcut }: { readonly text: string; readonly shortcut?: string }): ReactNode {
  return (
    <span className="meet-tooltip" aria-hidden="true">
      {text}
      {shortcut && <kbd>{shortcut}</kbd>}
    </span>
  );
}

function PluginButton({
  item,
  onPress,
  shortcutsEnabled,
  onPluginError,
}: {
  readonly item: ResolvedToolbarItem;
  readonly onPress: (item: ResolvedToolbarItem) => void;
  readonly shortcutsEnabled: boolean;
  readonly onPluginError?: PluginErrorHandler;
}): ReactNode {
  const ctx = usePluginContext();
  const labels = useMeetLabels();

  if (item.component) {
    const CustomToolbarComponent = item.component as ComponentType<PluginComponentProps>;
    return (
      <PluginErrorBoundary
        pluginId={item.pluginId}
        surface={`toolbar:${item.id}`}
        fallback={WebPluginErrorFallback}
        onError={onPluginError}
      >
        <PluginComponentRenderer
          component={CustomToolbarComponent}
          pluginId={item.pluginId}
          fallbackCtx={ctx}
        />
      </PluginErrorBoundary>
    );
  }

  const label = itemLabel(item, labels);
  const iconic = hasIcon(item);
  const shortcut = shortcutsEnabled ? SHORTCUT_HINT[item.pluginId] : undefined;
  return (
    <button
      type="button"
      className={cx(
        'meet-round-btn',
        !iconic && 'meet-round-btn--text',
        item.isActive && 'meet-round-btn--active',
        item.pluginId === 'builtin:recording' && item.isActive && 'meet-round-btn--recording',
      )}
      disabled={item.isDisabled}
      aria-pressed={item.isActive}
      aria-keyshortcuts={shortcut}
      data-toolbar-item={item.id}
      data-plugin-id={item.pluginId}
      onClick={() => onPress(item)}
    >
      <ItemIcon item={item} />
      <span className={iconic ? 'meet-sr-only' : undefined}>{label}</span>
      <Badge value={item.badgeValue} className="meet-round-btn__badge" itemId={item.id} />
      {iconic && <Tooltip text={label} shortcut={shortcut} />}
    </button>
  );
}

export interface ControlDockProps {
  readonly stageWidth: number | null;
  /** Buttons name and announce their key only when it works. */
  readonly shortcutsEnabled: boolean;
  readonly micMuted: boolean;
  readonly camOff: boolean;
  readonly screenSharing: boolean;
  readonly noiseSuppressionEnabled: boolean;
  readonly canAudio: boolean;
  readonly canVideo: boolean;
  readonly canScreen: boolean;
  readonly selectedDevices: Readonly<Record<DeviceKind, string>>;
  readonly onToggleMic: () => void;
  readonly onToggleCam: () => void;
  readonly onToggleScreen: () => void;
  readonly onToggleNoiseSuppression: () => void;
  readonly onSelectDevice: (kind: DeviceKind, deviceId: string) => void;
  readonly onPressItem: (item: ResolvedToolbarItem) => void;
  readonly onLeave: () => void;
  /** Given to those who may end the call for everyone: the leave button then offers both. */
  readonly onEndForEveryone?: () => void;
  /** The host's own control in place of the leave button. */
  readonly leaveControl?: ReactNode;
  readonly fullscreen: { readonly supported: boolean; readonly active: boolean; toggle(): void };
  readonly onPluginError?: PluginErrorHandler;
}

export function ControlDock({
  stageWidth,
  shortcutsEnabled,
  micMuted,
  camOff,
  screenSharing,
  noiseSuppressionEnabled,
  canAudio,
  canVideo,
  canScreen,
  selectedDevices,
  onToggleMic,
  onToggleCam,
  onToggleScreen,
  onToggleNoiseSuppression,
  onSelectDevice,
  onPressItem,
  onLeave,
  onEndForEveryone,
  leaveControl = null,
  fullscreen,
  onPluginError,
}: ControlDockProps): ReactNode {
  const labels = useMeetLabels();
  const { toolbar } = usePluginRegistry();
  const dockRef = useRef<HTMLElement | null>(null);
  const leaveControlRef = useRef<HTMLDivElement | null>(null);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);

  const close = useCallback(() => setOpenMenu(null), []);
  const toggleMenu = (menu: Exclude<OpenMenu, null>) =>
    setOpenMenu((current) => (current === menu ? null : menu));
  useDismissable(dockRef, openMenu, close);

  const compact = stageWidth !== null && stageWidth < COMPACT_DOCK_WIDTH;
  const hasLeaveControl = leaveControl !== null && leaveControl !== undefined && leaveControl !== false;
  const leaveControlSize = useElementSize(leaveControlRef, hasLeaveControl);
  const { visible, folded } = fitToolbarItems(
    toolbar.primary,
    stageWidth,
    canScreen,
    hasLeaveControl ? leaveControlSize?.width : undefined,
  );
  const menuItems = [...folded, ...toolbar.overflow];
  const foldedBadge = folded.some((item) => Boolean(item.badgeValue) && item.pluginId === 'builtin:chat');
  const showScreenInMenu = compact && canScreen;
  const hasMenu = true;

  const micLabel = micMuted ? labels.unmute : labels.mute;
  const camLabel = camOff ? labels.startVideo : labels.stopVideo;
  const screenLabel = screenSharing ? labels.stopShare : labels.shareScreen;

  return (
    <footer ref={dockRef} className="meet-dock" aria-label={labels.controls} role="toolbar">
      <div className="meet-split">
        <button
          type="button"
          className={cx('meet-round-btn', micMuted && 'meet-round-btn--off')}
          disabled={!canAudio}
          aria-label={micLabel}
          aria-keyshortcuts={shortcutsEnabled ? 'M' : undefined}
          data-control="mic"
          onClick={onToggleMic}
        >
          {micMuted ? <MicOffIcon /> : <MicIcon />}
          <Tooltip text={micLabel} shortcut={shortcutsEnabled ? 'M' : undefined} />
        </button>
        {!compact && canAudio && (
          <button
            type="button"
            className="meet-split__chevron"
            aria-label={labels.audioDevices}
            aria-haspopup="menu"
            aria-expanded={openMenu === 'audio'}
            data-popover-trigger
            data-control="mic-devices"
            onClick={() => toggleMenu('audio')}
          >
            <ChevronUpIcon size={14} />
          </button>
        )}
        {openMenu === 'audio' && (
          <DeviceMenu
            kind="audio"
            selected={selectedDevices}
            onSelect={onSelectDevice}
            noiseSuppressionEnabled={noiseSuppressionEnabled}
            onToggleNoiseSuppression={onToggleNoiseSuppression}
          />
        )}
      </div>

      <div className="meet-split">
        <button
          type="button"
          className={cx('meet-round-btn', camOff && 'meet-round-btn--off')}
          disabled={!canVideo}
          aria-label={camLabel}
          aria-keyshortcuts={shortcutsEnabled ? 'V' : undefined}
          data-control="cam"
          onClick={onToggleCam}
        >
          {camOff ? <VideoOffIcon /> : <VideoIcon />}
          <Tooltip text={camLabel} shortcut={shortcutsEnabled ? 'V' : undefined} />
        </button>
        {!compact && canVideo && (
          <button
            type="button"
            className="meet-split__chevron"
            aria-label={labels.videoDevices}
            aria-haspopup="menu"
            aria-expanded={openMenu === 'video'}
            data-popover-trigger
            data-control="cam-devices"
            onClick={() => toggleMenu('video')}
          >
            <ChevronUpIcon size={14} />
          </button>
        )}
        {openMenu === 'video' && (
          <DeviceMenu kind="video" selected={selectedDevices} onSelect={onSelectDevice} />
        )}
      </div>

      {canScreen && !compact && (
        <button
          type="button"
          className={cx('meet-round-btn', screenSharing && 'meet-round-btn--active')}
          aria-label={screenLabel}
          data-control="screen"
          onClick={onToggleScreen}
        >
          <ScreenShareIcon />
          <Tooltip text={screenLabel} />
        </button>
      )}

      <span className="meet-dock__divider" aria-hidden="true" />

      <div className="meet-dock__group" data-slot="toolbar.primary">
        {visible.map((item) => (
          <PluginButton
            key={`${item.pluginId}:${item.id}`}
            item={item}
            onPress={onPressItem}
            shortcutsEnabled={shortcutsEnabled}
            onPluginError={onPluginError}
          />
        ))}
      </div>

      {hasMenu && (
        <div className="meet-split" data-slot="toolbar.overflow">
          <button
            type="button"
            className={cx('meet-round-btn', openMenu === 'more' && 'meet-round-btn--active')}
            aria-label={labels.more}
            aria-haspopup="menu"
            aria-expanded={openMenu === 'more'}
            data-popover-trigger
            data-control="overflow"
            onClick={() => toggleMenu('more')}
          >
            <MoreVerticalIcon />
            <Badge value={foldedBadge} className="meet-round-btn__badge" />
            <Tooltip text={labels.more} />
          </button>

          {openMenu === 'more' && (
            <div
              className="meet-popover meet-popover--end"
              role="menu"
              aria-label={labels.more}
              data-popover="more"
            >
              {menuItems.map((item) => (
                <button
                  key={`${item.pluginId}:${item.id}`}
                  type="button"
                  role="menuitem"
                  className={cx('meet-menu-item', item.isActive && 'meet-menu-item--active')}
                  disabled={item.isDisabled}
                  data-overflow-item={item.id}
                  onClick={() => {
                    close();
                    onPressItem(item);
                  }}
                >
                  <span className="meet-menu-item__icon">
                    <ItemIcon item={item} />
                  </span>
                  <span className="meet-menu-item__label">{itemLabel(item, labels)}</span>
                  <Badge value={item.badgeValue} />
                </button>
              ))}
              {menuItems.length > 0 && <div className="meet-menu__divider" role="separator" />}
              {showScreenInMenu && (
                <button
                  type="button"
                  role="menuitem"
                  className="meet-menu-item"
                  data-control="screen"
                  onClick={() => {
                    close();
                    onToggleScreen();
                  }}
                >
                  <span className="meet-menu-item__icon">
                    <ScreenShareIcon />
                  </span>
                  <span className="meet-menu-item__label">{screenLabel}</span>
                </button>
              )}
              {compact && canAudio && (
                <button
                  type="button"
                  role="menuitem"
                  className="meet-menu-item"
                  onClick={() => setOpenMenu('audio')}
                >
                  <span className="meet-menu-item__icon">
                    <MicIcon />
                  </span>
                  <span className="meet-menu-item__label">{labels.audioDevices}</span>
                </button>
              )}
              {compact && canVideo && (
                <button
                  type="button"
                  role="menuitem"
                  className="meet-menu-item"
                  onClick={() => setOpenMenu('video')}
                >
                  <span className="meet-menu-item__icon">
                    <VideoIcon />
                  </span>
                  <span className="meet-menu-item__label">{labels.videoDevices}</span>
                </button>
              )}
              {fullscreen.supported && (
                <button
                  type="button"
                  role="menuitem"
                  className="meet-menu-item"
                  data-control="fullscreen"
                  onClick={() => {
                    close();
                    fullscreen.toggle();
                  }}
                >
                  <span className="meet-menu-item__icon">
                    {fullscreen.active ? <MinimizeIcon /> : <MaximizeIcon />}
                  </span>
                  <span className="meet-menu-item__label">
                    {fullscreen.active ? labels.exitFullscreen : labels.enterFullscreen}
                  </span>
                </button>
              )}
              <div className="meet-menu__group">
                <DataSaverMenuItem />
              </div>
            </div>
          )}
        </div>
      )}

      <span className="meet-dock__divider" aria-hidden="true" />

      {hasLeaveControl ? (
        <div ref={leaveControlRef} className="meet-dock__leave" data-control="host-leave">
          {leaveControl}
        </div>
      ) : (
        <div className="meet-split">
          <button
            type="button"
            className="meet-round-btn meet-round-btn--leave"
            aria-label={labels.leave}
            {...(onEndForEveryone
              ? {
                  'aria-haspopup': 'menu' as const,
                  'aria-expanded': openMenu === 'leave',
                  'data-popover-trigger': true,
                  'data-control': 'leave-menu',
                  onClick: () => toggleMenu('leave'),
                }
              : { 'data-control': 'leave', onClick: onLeave })}
          >
            <PhoneOffIcon size={22} />
            <Tooltip text={labels.leave} />
          </button>
          {onEndForEveryone && openMenu === 'leave' && (
            <div
              className="meet-popover meet-popover--end"
              role="menu"
              aria-label={labels.leave}
              data-popover="leave"
            >
              <button
                type="button"
                role="menuitem"
                className="meet-menu-item"
                data-control="leave"
                onClick={() => {
                  close();
                  onLeave();
                }}
              >
                <span className="meet-menu-item__label">{labels.leave}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="meet-menu-item meet-menu-item--danger"
                data-control="end-for-everyone"
                onClick={() => {
                  close();
                  onEndForEveryone();
                }}
              >
                <span className="meet-menu-item__label">{labels.endForEveryone}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </footer>
  );
}

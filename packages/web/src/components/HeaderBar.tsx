import { useEffect, useState, type ReactNode } from 'react';
import type { MeetingConnectionState } from '@scriptechn/meet-client-core';
import { PluginSlot, usePluginRegistry } from '@scriptechn/meet-react-core';
import type { StageLayoutMode } from '../stage-layout.js';
import { cx, formatDuration } from '../utils.js';
import { BrandMark } from './Brand.js';
import {
  LayoutAutoIcon,
  LayoutGridIcon,
  LayoutSpeakerIcon,
  LockIcon,
  ShieldLockIcon,
} from './Icons.js';
import { useMeetLabels } from './MeetUi.js';
import { NetworkQualityBadge } from './NetworkQualityBadge.js';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';

/** Ticks on its own so the rest of the meeting does not re-render every second. */
function CallTimer({ connectedAt }: { readonly connectedAt: number | null }): ReactNode {
  const labels = useMeetLabels();
  const [now, setNow] = useState(() => connectedAt ?? 0);

  useEffect(() => {
    if (connectedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [connectedAt]);

  const seconds = connectedAt === null ? 0 : (now - connectedAt) / 1000;
  return (
    <span className="meet-header__timer" role="timer" aria-label={labels.callDuration}>
      {formatDuration(seconds)}
    </span>
  );
}

const LAYOUT_MODES = [
  { mode: 'auto', icon: LayoutAutoIcon, labelKey: 'layoutAuto' },
  { mode: 'gallery', icon: LayoutGridIcon, labelKey: 'layoutGallery' },
  { mode: 'speaker', icon: LayoutSpeakerIcon, labelKey: 'layoutSpeaker' },
] as const;

export function HeaderBar({
  title,
  connectionState,
  connectedAt,
  showTimer,
  locked,
  encryptionActive,
  layoutMode,
  onLayoutModeChange,
}: {
  readonly title: string;
  readonly connectionState: MeetingConnectionState;
  readonly connectedAt: number | null;
  readonly showTimer: boolean;
  readonly locked: boolean;
  readonly encryptionActive: boolean;
  readonly layoutMode?: StageLayoutMode;
  readonly onLayoutModeChange?: (mode: StageLayoutMode) => void;
}): ReactNode {
  const labels = useMeetLabels();
  const registry = usePluginRegistry();
  const status =
    connectionState === 'reconnecting'
      ? labels.reconnecting
      : connectionState === 'held'
        ? labels.onHold
        : null;
  const hasEndSlot = registry.getSlot('header.end').length > 0;
  const showLayoutSwitcher = Boolean(onLayoutModeChange);

  return (
    <header className="meet-header">
      <div className="meet-header__pill meet-header__start" data-slot="header.start">
        <BrandMark />
        <span className="meet-header__title" title={title}>
          {title}
        </span>
        {showTimer && <CallTimer connectedAt={connectedAt} />}
        {encryptionActive && (
          <span
            className="meet-header__shield"
            role="img"
            title={labels.encryptedHint}
            aria-label={labels.encrypted}
          >
            <ShieldLockIcon size={17} />
          </span>
        )}
        {locked && (
          <span className="meet-pill meet-pill--warning">
            <LockIcon size={12} />
            {labels.locked}
          </span>
        )}
        <NetworkQualityBadge />
        <PluginSlot slotId="header.start" fallback={WebPluginErrorFallback} />
      </div>

      {(status !== null || registry.getSlot('header.center').length > 0) && (
        <div className="meet-header__pill meet-header__center" data-slot="header.center">
          {status && (
            <span className="meet-pill meet-pill--warning" role="status">
              {status}
            </span>
          )}
          <PluginSlot slotId="header.center" fallback={WebPluginErrorFallback} />
        </div>
      )}

      {(showLayoutSwitcher || hasEndSlot) && (
        <div className="meet-header__pill meet-header__end" data-slot="header.end">
          {showLayoutSwitcher && onLayoutModeChange && (
            <div
              className="meet-layout-switch"
              role="radiogroup"
              aria-label={labels.layoutView}
              data-layout-switcher="true"
            >
              {LAYOUT_MODES.map(({ mode, icon: Icon, labelKey }, index) => {
                const active = (layoutMode ?? 'auto') === mode;
                const label = labels[labelKey];
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={label}
                    title={label}
                    className={cx(
                      'meet-layout-switch__btn',
                      active && 'meet-layout-switch__btn--active',
                    )}
                    data-layout-mode={mode}
                    onClick={() => onLayoutModeChange(mode)}
                    onKeyDown={(ev) => {
                      if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
                      ev.preventDefault();
                      const delta = ev.key === 'ArrowRight' ? 1 : -1;
                      const nextIndex = (index + delta + LAYOUT_MODES.length) % LAYOUT_MODES.length;
                      const nextMode = LAYOUT_MODES[nextIndex]!.mode;
                      onLayoutModeChange(nextMode);
                      const group = ev.currentTarget.parentElement;
                      const targetBtn = group?.querySelector<HTMLButtonElement>(
                        `[data-layout-mode="${nextMode}"]`,
                      );
                      targetBtn?.focus();
                    }}
                  >
                    <Icon size={15} />
                    <span className="meet-layout-switch__label">{label}</span>
                  </button>
                );
              })}
            </div>
          )}
          <PluginSlot slotId="header.end" fallback={WebPluginErrorFallback} />
        </div>
      )}
    </header>
  );
}

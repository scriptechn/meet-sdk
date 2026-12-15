import { useEffect, useState, type ReactNode } from 'react';
import type { MeetingConnectionState } from '@scriptechn/meet-client-core';
import { PluginSlot, usePluginRegistry } from '@scriptechn/meet-react-core';
import { formatDuration } from '../utils.js';
import { BrandMark } from './Brand.js';
import { LockIcon, ShieldLockIcon } from './Icons.js';
import { useMeetLabels } from './MeetUi.js';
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

export function HeaderBar({
  title,
  connectionState,
  connectedAt,
  locked,
  encryptionActive,
}: {
  readonly title: string;
  readonly connectionState: MeetingConnectionState;
  readonly connectedAt: number | null;
  readonly locked: boolean;
  readonly encryptionActive: boolean;
}): ReactNode {
  const labels = useMeetLabels();
  const registry = usePluginRegistry();
  const status =
    connectionState === 'reconnecting'
      ? labels.reconnecting
      : connectionState === 'held'
        ? labels.onHold
        : null;

  return (
    <header className="meet-header">
      <div className="meet-header__pill meet-header__start" data-slot="header.start">
        <BrandMark />
        <span className="meet-header__title" title={title}>
          {title}
        </span>
        <CallTimer connectedAt={connectedAt} />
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

      {registry.getSlot('header.end').length > 0 && (
        <div className="meet-header__pill meet-header__end" data-slot="header.end">
          <PluginSlot slotId="header.end" fallback={WebPluginErrorFallback} />
        </div>
      )}
    </header>
  );
}

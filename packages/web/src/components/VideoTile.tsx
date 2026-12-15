import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { MediaStreamLike, TileViewport } from '@scriptechn/meet-client-core';
import type { ParticipantSnapshot } from '@scriptechn/meet-protocol';
import { PluginSlot, useViewportLayer } from '@scriptechn/meet-react-core';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';

export interface VideoTileSlotExtra {
  readonly peerId: string;
  readonly displayName: string;
  readonly role?: string;
  readonly participant?: ParticipantSnapshot | null;
  readonly isLocal: boolean;
  readonly isScreenShare: boolean;
  readonly consumerId?: string | null;
  readonly micMuted: boolean;
  readonly camOff: boolean;
  readonly isActiveSpeaker: boolean;
  readonly score?: number;
  readonly [key: string]: unknown;
}

export interface VideoTileProps {
  readonly peerId: string;
  readonly displayName: string;
  readonly role?: string;
  readonly avatarUrl?: string;
  readonly participant?: ParticipantSnapshot | null;
  readonly stream?: MediaStreamLike | null;
  /** Consumer ID of the remote video track — drives automatic simulcast spatial layer selection. */
  readonly consumerId?: string | null;
  /** Mirrors local webcam video horizontally (ignored when `isScreenShare` is true). */
  readonly isLocal?: boolean;
  /** Renders screen share without horizontal mirroring and with `object-fit: contain`. */
  readonly isScreenShare?: boolean;
  readonly micMuted?: boolean;
  readonly camOff?: boolean;
  readonly paused?: boolean;
  readonly isActiveSpeaker?: boolean;
  /** Mediasoup consumer network quality score (0..10). */
  readonly score?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
  /** Additional metadata forwarded into `tile.badge`, `tile.overlay`, and `tile.menu` plugin slots. */
  readonly tileExtra?: Readonly<Record<string, unknown>>;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

function getQualityLevel(score: number): {
  readonly bars: number;
  readonly label: string;
  readonly tone: 'good' | 'fair' | 'poor';
} {
  if (score >= 8) {
    return { bars: 4, label: `Excellent (${score}/10)`, tone: 'good' };
  }
  if (score >= 5) {
    return { bars: 3, label: `Good (${score}/10)`, tone: 'good' };
  }
  if (score >= 3) {
    return { bars: 2, label: `Fair (${score}/10)`, tone: 'fair' };
  }
  return { bars: 1, label: `Poor (${score}/10)`, tone: 'poor' };
}

/**
 * Responsive meeting video tile with:
 * - Safe `MediaStream` attachment (`autoPlay`, `playsInline`, `muted`)
 * - Automatic local webcam horizontal mirror
 * - Camera-off / paused avatar & initials slate + audio-off badge
 * - Active-speaker highlight ring & network quality score bars
 * - Automatic simulcast spatial layer selection via `ResizeObserver` + `useViewportLayer`
 * - Isolated `tile.badge`, `tile.overlay`, and `tile.menu` plugin slots
 */
export function VideoTile({
  peerId,
  displayName,
  role,
  avatarUrl,
  participant = null,
  stream = null,
  consumerId = null,
  isLocal = false,
  isScreenShare = false,
  micMuted = false,
  camOff = false,
  paused = false,
  isActiveSpeaker = false,
  score,
  className,
  style,
  tileExtra,
}: VideoTileProps): ReactNode {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [viewport, setViewport] = useState<TileViewport | null>(null);

  const showVideo = Boolean(stream) && !camOff && !paused;

  // Attach MediaStream to the underlying <video> element without recreating the stream
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    const targetStream = showVideo ? (stream as unknown as MediaStream) : null;
    if (videoEl.srcObject !== targetStream) {
      videoEl.srcObject = targetStream;
    }

    if (targetStream && typeof videoEl.play === 'function') {
      void videoEl.play().catch(() => {
        // Ignore browser autoplay policy rejections on muted preview
      });
    }

    return () => {
      if (videoEl.srcObject) {
        videoEl.srcObject = null;
      }
    };
  }, [stream, showVideo]);

  // Observe tile dimensions & visibility to select optimal simulcast spatial layer
  useEffect(() => {
    if (!consumerId) return;
    const node = containerRef.current;
    if (!node) return;

    let currentWidth = Math.round(node.clientWidth || 0);
    let currentHeight = Math.round(node.clientHeight || 0);
    let currentVisible = currentWidth > 0 && currentHeight > 0;

    const publish = () => {
      setViewport((prev) => {
        if (
          prev &&
          prev.width === currentWidth &&
          prev.height === currentHeight &&
          prev.visible === currentVisible
        ) {
          return prev;
        }
        return {
          width: currentWidth,
          height: currentHeight,
          visible: currentVisible,
        };
      });
    };

    if (currentWidth > 0 || currentHeight > 0) {
      publish();
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        currentWidth = Math.round(entry.contentRect.width);
        currentHeight = Math.round(entry.contentRect.height);
        if (currentWidth === 0 || currentHeight === 0) {
          currentVisible = false;
        }
        publish();
      });
      resizeObserver.observe(node);
    }

    let intersectionObserver: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      intersectionObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        currentVisible = entry.isIntersecting && currentWidth > 0 && currentHeight > 0;
        publish();
      });
      intersectionObserver.observe(node);
    }

    return () => {
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
    };
  }, [consumerId]);

  useViewportLayer(consumerId, viewport);

  const slotExtra: VideoTileSlotExtra = useMemo(
    () => ({
      ...(tileExtra ?? {}),
      peerId,
      displayName,
      role,
      participant,
      isLocal,
      isScreenShare,
      consumerId,
      micMuted,
      camOff,
      isActiveSpeaker,
      score,
    }),
    [
      tileExtra,
      peerId,
      displayName,
      role,
      participant,
      isLocal,
      isScreenShare,
      consumerId,
      micMuted,
      camOff,
      isActiveSpeaker,
      score,
    ],
  );

  const quality = typeof score === 'number' ? getQualityLevel(score) : null;
  const shouldMirror = isLocal && !isScreenShare;

  const tileClasses = [
    'meet-tile',
    isActiveSpeaker ? 'meet-tile--speaking' : '',
    isScreenShare ? 'meet-tile--screen' : '',
    !showVideo ? 'meet-tile--cam-off' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={containerRef}
      className={tileClasses}
      style={style}
      data-peer-id={peerId}
      data-local={isLocal ? 'true' : 'false'}
      data-screen-share={isScreenShare ? 'true' : 'false'}
      data-speaking={isActiveSpeaker ? 'true' : 'false'}
    >
      {showVideo ? (
        <video
          ref={videoRef}
          className={[
            'meet-tile__video',
            shouldMirror ? 'meet-tile__video--mirrored' : '',
            isScreenShare ? 'meet-tile__video--contain' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          autoPlay
          playsInline
          muted
        />
      ) : (
        <div className="meet-tile__slate" aria-label={`${displayName} camera off`}>
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt={displayName}
              className="meet-tile__avatar-img"
            />
          ) : (
            <div className="meet-tile__avatar" aria-hidden="true">
              {getInitials(displayName)}
            </div>
          )}
          <span className="meet-tile__slate-status">
            {paused ? 'Video paused' : 'Camera off'}
          </span>
        </div>
      )}

      {/* Top row: plugin tile badges + network quality + plugin tile menu */}
      <div className="meet-tile__top">
        <div className="meet-tile__badges">
          {isScreenShare && (
            <span className="meet-chip meet-chip--accent">Screen</span>
          )}
          <PluginSlot<VideoTileSlotExtra>
            slotId="tile.badge"
            extra={slotExtra}
            fallback={WebPluginErrorFallback}
          />
        </div>

        <div className="meet-tile__top-right">
          {quality && (
            <div
              className={`meet-quality meet-quality--${quality.tone}`}
              title={`Network quality: ${quality.label}`}
              aria-label={`Network quality: ${quality.label}`}
              data-network-score={score}
            >
              {[1, 2, 3, 4].map((level) => (
                <span
                  key={level}
                  className={[
                    'meet-quality__bar',
                    `meet-quality__bar--${level}`,
                    level <= quality.bars ? 'meet-quality__bar--active' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                />
              ))}
            </div>
          )}
          <div className="meet-tile__menu">
            <PluginSlot<VideoTileSlotExtra>
              slotId="tile.menu"
              extra={slotExtra}
              fallback={WebPluginErrorFallback}
            />
          </div>
        </div>
      </div>

      {/* Plugin tile overlay slot */}
      <div className="meet-tile__overlay">
        <PluginSlot<VideoTileSlotExtra>
          slotId="tile.overlay"
          extra={slotExtra}
          fallback={WebPluginErrorFallback}
        />
      </div>

      {/* Bottom nameplate: mute state, display name, role */}
      <div className="meet-tile__footer">
        <div className="meet-tile__nameplate">
          {micMuted && (
            <span
              className="meet-tile__muted-badge"
              title="Microphone muted"
              aria-label="Microphone muted"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="2" y1="2" x2="22" y2="22" />
                <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
                <path d="M5 10v2a7 7 0 0 0 12 5" />
                <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
                <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
                <line x1="12" y1="19" x2="12" y2="22" />
              </svg>
            </span>
          )}
          <span className="meet-tile__name">
            {displayName}
            {isLocal ? ' (You)' : ''}
          </span>
          {role && <span className="meet-tile__role">{role}</span>}
        </div>
      </div>
    </div>
  );
}

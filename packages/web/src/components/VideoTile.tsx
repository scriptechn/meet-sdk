import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import type { MediaStreamLike, TileViewport } from '@scriptechn/meet-client-core';
import type { ParticipantSnapshot } from '@scriptechn/meet-protocol';
import { PluginSlot, useViewportLayer } from '@scriptechn/meet-react-core';
import { formatMeetLabel, type MeetLabels } from '../theme.js';
import { cx, getInitials } from '../utils.js';
import { MicOffIcon, PinIcon, PinOffIcon } from './Icons.js';
import { formatRole, useMeetUi } from './MeetUi.js';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';
import { VoiceLevelBars } from './VoiceLevelBars.js';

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
  readonly isPinned?: boolean;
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
  /** This person's connection dropped and may come back: says so instead of a still picture. */
  readonly away?: boolean;
  readonly isActiveSpeaker?: boolean;
  readonly isPinned?: boolean;
  readonly onTogglePin?: () => void;
  /** Mediasoup consumer network quality score (0..10). */
  readonly score?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
  /** Additional metadata forwarded into `tile.badge`, `tile.overlay`, and `tile.menu` plugin slots. */
  readonly tileExtra?: Readonly<Record<string, unknown>>;
  /** Makes the whole tile a button (plugin controls on the tile stay independently clickable). */
  readonly onActivate?: () => void;
  readonly activateLabel?: string;
  /** Extra host controls, revealed on hover or keyboard focus next to the `tile.menu` slot. */
  readonly controls?: ReactNode;
}

type QualityTone = 'good' | 'fair' | 'poor';

const QUALITY_LABEL: Record<QualityTone, keyof MeetLabels> = {
  good: 'networkGood',
  fair: 'networkFair',
  poor: 'networkPoor',
};

function getQuality(score: number): { readonly bars: number; readonly tone: QualityTone } {
  if (score >= 7) return { bars: 3, tone: 'good' };
  if (score >= 4) return { bars: 2, tone: 'fair' };
  return { bars: 1, tone: 'poor' };
}

/**
 * Reports the tile's size and visibility for simulcast layer selection.
 * A separate component so resizing updates this alone, not the tile and its plugin slots.
 */
function ViewportReporter({
  consumerId,
  containerRef,
}: {
  readonly consumerId: string;
  readonly containerRef: RefObject<HTMLDivElement | null>;
}): ReactNode {
  const [viewport, setViewport] = useState<TileViewport | null>(null);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;

    let width = Math.round(node.clientWidth || 0);
    let height = Math.round(node.clientHeight || 0);
    let intersecting = true;

    const publish = () => {
      const visible = intersecting && width > 0 && height > 0;
      setViewport((prev) =>
        prev && prev.width === width && prev.height === height && prev.visible === visible
          ? prev
          : { width, height, visible },
      );
    };

    if (width > 0 || height > 0) publish();

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        width = Math.round(entry.contentRect.width);
        height = Math.round(entry.contentRect.height);
        publish();
      });
      resizeObserver.observe(node);
    }

    let intersectionObserver: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      intersectionObserver = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        intersecting = entry.isIntersecting;
        publish();
      });
      intersectionObserver.observe(node);
    }

    return () => {
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
    };
  }, [consumerId, containerRef]);

  useViewportLayer(consumerId, viewport);
  return null;
}

/**
 * Responsive meeting video tile with:
 * - Safe `MediaStream` attachment (`autoPlay`, `playsInline`, `muted`)
 * - Automatic local webcam horizontal mirror, and letterboxing for portrait cameras on wide tiles
 * - Camera-off / paused avatar slate
 * - Active-speaker ring, and network bars that stay hidden until hover or a degraded connection
 * - Automatic simulcast spatial layer selection via `ResizeObserver` + `IntersectionObserver`
 * - Isolated `tile.badge`, `tile.overlay`, and `tile.menu` plugin slots
 *
 * Wrapped in `React.memo`: keep `controls`, `style` and `tileExtra` referentially stable.
 */
export const VideoTile = memo(function VideoTile({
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
  away = false,
  isActiveSpeaker = false,
  isPinned = false,
  onTogglePin,
  score,
  className,
  style,
  tileExtra,
  onActivate,
  activateLabel,
  controls,
}: VideoTileProps): ReactNode {
  const { labels, roleLabels } = useMeetUi();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [portraitSource, setPortraitSource] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);

  const showVideo = Boolean(stream) && !camOff && !paused && !away;
  const slateStatus = away ? labels.connectionLost : paused ? labels.videoPaused : null;

  // Attach MediaStream to the underlying <video> element without recreating the stream
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl || !showVideo) return;

    const targetStream = stream as unknown as MediaStream;
    if (videoEl.srcObject !== targetStream) {
      videoEl.srcObject = targetStream;
    }
    if (typeof videoEl.play === 'function') {
      void videoEl.play().catch(() => {
        // Ignore browser autoplay policy rejections on muted preview
      });
    }

    const measure = () => {
      if (videoEl.videoWidth === 0) return;
      setHasFrame(true);
      setPortraitSource(videoEl.videoHeight > videoEl.videoWidth);
    };
    videoEl.addEventListener('loadedmetadata', measure);
    videoEl.addEventListener('resize', measure);

    return () => {
      videoEl.removeEventListener('loadedmetadata', measure);
      videoEl.removeEventListener('resize', measure);
      videoEl.srcObject = null;
      setHasFrame(false);
    };
  }, [stream, showVideo]);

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
      isPinned,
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
      isPinned,
      score,
    ],
  );

  const quality = typeof score === 'number' ? getQuality(score) : null;
  const qualityLabel = quality
    ? formatMeetLabel(labels.networkQuality, {
        quality: `${labels[QUALITY_LABEL[quality.tone]]} (${score}/10)`,
      })
    : '';
  const visibleName =
    isLocal && !isScreenShare ? formatMeetLabel(labels.nameWithYou, { name: displayName }) : displayName;

  return (
    <div
      ref={containerRef}
      className={cx(
        'meet-tile',
        isActiveSpeaker && 'meet-tile--speaking',
        isPinned && 'meet-tile--pinned',
        isScreenShare && 'meet-tile--screen',
        !showVideo && 'meet-tile--cam-off',
        onActivate && 'meet-tile--interactive',
        className,
      )}
      style={style}
      data-peer-id={peerId}
      data-local={isLocal ? 'true' : 'false'}
      data-screen-share={isScreenShare ? 'true' : 'false'}
      data-speaking={isActiveSpeaker ? 'true' : 'false'}
      data-pinned={isPinned ? 'true' : 'false'}
      data-away={away ? 'true' : undefined}
    >
      {consumerId && <ViewportReporter consumerId={consumerId} containerRef={containerRef} />}

      {showVideo ? (
        <video
          ref={videoRef}
          className={cx(
            'meet-tile__video',
            isLocal && !isScreenShare && 'meet-tile__video--mirrored',
            isScreenShare && 'meet-tile__video--contain',
            portraitSource && 'meet-tile__video--portrait',
          )}
          autoPlay
          playsInline
          muted
        />
      ) : (
        <div
          className="meet-tile__slate"
          role="img"
          aria-label={
            slateStatus
              ? `${displayName}, ${slateStatus}`
              : formatMeetLabel(labels.cameraOffFor, { name: displayName })
          }
        >
          {avatarUrl ? (
            <img src={avatarUrl} alt="" className="meet-tile__avatar meet-tile__avatar--img" />
          ) : (
            <div className="meet-tile__avatar" aria-hidden="true">
              {getInitials(displayName)}
            </div>
          )}
          {slateStatus && <span className="meet-tile__slate-status">{slateStatus}</span>}
        </div>
      )}

      {showVideo && isScreenShare && !hasFrame && (
        <p className="meet-tile__starting" role="status">
          {labels.screenStarting}
        </p>
      )}

      {/* Always there, so a screen reader hears the change */}
      {!isLocal && !isScreenShare && (
        <span className="meet-sr-only" role="status">
          {away ? `${displayName}, ${labels.connectionLost}` : ''}
        </span>
      )}

      {onActivate && (
        <button
          type="button"
          className="meet-tile__activate"
          aria-label={activateLabel}
          title={activateLabel}
          onClick={onActivate}
        />
      )}

      <div className="meet-tile__overlay">
        <PluginSlot<VideoTileSlotExtra>
          slotId="tile.overlay"
          extra={slotExtra}
          fallback={WebPluginErrorFallback}
        />
      </div>

      <div className="meet-tile__top">
        <div className="meet-tile__badges">
          <PluginSlot<VideoTileSlotExtra>
            slotId="tile.badge"
            extra={slotExtra}
            fallback={WebPluginErrorFallback}
          />
        </div>
        <div className="meet-tile__menu">
          <PluginSlot<VideoTileSlotExtra>
            slotId="tile.menu"
            extra={slotExtra}
            fallback={WebPluginErrorFallback}
          />
          {onTogglePin && (
            <button
              type="button"
              className={cx('meet-tile__control', isPinned && 'meet-tile__control--active')}
              aria-label={isPinned ? labels.unpinTile : labels.pinTile}
              aria-pressed={isPinned}
              title={isPinned ? labels.unpinTile : labels.pinTile}
              data-control="pin-tile"
              onClick={(ev) => {
                ev.stopPropagation();
                onTogglePin();
              }}
            >
              {isPinned ? <PinOffIcon size={15} /> : <PinIcon size={15} />}
            </button>
          )}
          {controls}
        </div>
      </div>

      <div className="meet-tile__nameplate">
        {micMuted && !away && (
          <span
            className="meet-tile__muted-badge"
            role="img"
            title={labels.microphoneMuted}
            aria-label={labels.microphoneMuted}
          >
            <MicOffIcon size={14} />
          </span>
        )}
        {!isScreenShare && !micMuted && !away && (
          <VoiceLevelBars peerId={peerId} muted={micMuted} isActiveSpeaker={isActiveSpeaker} />
        )}
        <bdi className="meet-tile__name">{visibleName}</bdi>
        {role && !isScreenShare && (
          <span className="meet-tile__role">{formatRole(role, roleLabels)}</span>
        )}
        {quality && !away && (
          <span
            className={`meet-quality meet-quality--${quality.tone}`}
            role="img"
            title={qualityLabel}
            aria-label={qualityLabel}
            data-network-score={score}
          >
            {[1, 2, 3].map((level) => (
              <i key={level} className={level <= quality.bars ? 'meet-quality__bar--on' : undefined} />
            ))}
          </span>
        )}
      </div>
    </div>
  );
});

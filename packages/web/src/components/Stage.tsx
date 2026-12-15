import { useCallback, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useElementSize } from '../hooks/use-element-size.js';
import { computeGridTileSize, resolveStageLayout } from '../stage-layout.js';
import { cx } from '../utils.js';
import { ChevronUpIcon, MinusIcon } from './Icons.js';
import { useMeetLabels } from './MeetUi.js';
import { VideoTile, type VideoTileProps } from './VideoTile.js';

export interface StageTile extends VideoTileProps {
  readonly key: string;
  readonly isLocal: boolean;
  readonly isScreenShare: boolean;
}

const GRID_GAP = 12;

/**
 * Arranges tiles for the current layout. Tiles always share one parent and only change class names,
 * so switching layout never remounts a `<video>` element or interrupts its stream.
 */
export function Stage({ tiles }: { readonly tiles: readonly StageTile[] }): ReactNode {
  const labels = useMeetLabels();
  const gridRef = useRef<HTMLDivElement | null>(null);
  const size = useElementSize(gridRef);
  const [swapped, setSwapped] = useState(false);
  const [selfHidden, setSelfHidden] = useState(false);

  const layout = resolveStageLayout(tiles);
  const swap = useCallback(() => setSwapped((v) => !v), []);

  const hideSelfControl = useMemo(
    () => (
      <button
        type="button"
        className="meet-tile__control"
        aria-label={labels.hideSelfView}
        title={labels.hideSelfView}
        data-control="hide-self-view"
        onClick={() => setSelfHidden(true)}
      >
        <MinusIcon size={16} />
      </button>
    ),
    [labels.hideSelfView],
  );

  const gridTile =
    layout === 'grid' && size
      ? computeGridTileSize(size.width, size.height, tiles.length, GRID_GAP)
      : null;
  const gridStyle = gridTile
    ? ({
        '--meet-grid-tile-width': `${gridTile.width}px`,
        '--meet-grid-tile-height': `${gridTile.height}px`,
      } as CSSProperties)
    : undefined;

  const spotlightKey =
    layout === 'spotlight'
      ? // A remote share wins over your own, which you can already see
        (tiles.find((t) => t.isScreenShare && !t.isLocal) ?? tiles.find((t) => t.isScreenShare))?.key
      : undefined;

  return (
    <div className="meet-stage__canvas" data-stage-layout={layout}>
      <div
        ref={gridRef}
        className={cx('meet-grid', `meet-grid--${layout}`)}
        style={gridStyle}
        data-video-grid="true"
        data-tile-count={tiles.length}
      >
        {tiles.length === 0 && (
          <div className="meet-empty">
            <p>{labels.waitingForParticipants}</p>
          </div>
        )}
        {tiles.map(({ key, ...tile }) => {
          if (layout === 'duo') {
            const isFloating = tile.isLocal !== swapped;
            const isHiddenSelf = isFloating && tile.isLocal && selfHidden;
            return (
              <VideoTile
                key={key}
                {...tile}
                className={cx(
                  isFloating ? 'meet-tile--float' : 'meet-tile--bleed',
                  isHiddenSelf && 'meet-tile--hidden',
                )}
                onActivate={isFloating ? swap : undefined}
                activateLabel={isFloating ? labels.swapViews : undefined}
                controls={isFloating && tile.isLocal ? hideSelfControl : undefined}
              />
            );
          }
          return (
            <VideoTile
              key={key}
              {...tile}
              className={cx(
                layout === 'solo' && 'meet-tile--bleed',
                key === spotlightKey && 'meet-tile--spotlight',
              )}
            />
          );
        })}
      </div>

      {layout === 'solo' && (
        <p className="meet-stage__hint" role="status">
          {labels.waitingForOthers}
        </p>
      )}

      {layout === 'duo' && selfHidden && !swapped && (
        <button
          type="button"
          className="meet-self-chip"
          data-control="show-self-view"
          onClick={() => setSelfHidden(false)}
        >
          <ChevronUpIcon size={16} />
          {labels.showSelfView}
        </button>
      )}
    </div>
  );
}

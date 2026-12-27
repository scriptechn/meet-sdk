import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type ErrorInfo,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  PluginComponentRenderer,
  PluginErrorBoundary,
  type MeetingPluginContext,
  type PluginComponentProps,
  type ResolvedPanel,
} from '@scriptechn/meet-react-core';
import { formatMeetLabel } from '../theme.js';
import { cx } from '../utils.js';
import { Badge } from './Badge.js';
import { builtInTitle } from './built-in-labels.js';
import { XIcon } from './Icons.js';
import { useMeetLabels } from './MeetUi.js';
import { WebPluginErrorFallback } from './PluginErrorFallback.js';

export interface SidePanelDrawerProps {
  readonly panels: readonly ResolvedPanel[];
  readonly mountedPanels: readonly ResolvedPanel[];
  readonly activePanel: ResolvedPanel | null;
  readonly pluginContext: MeetingPluginContext;
  readonly onSelectPanel: (panelId: string) => void;
  readonly onClosePanel: () => void;
  readonly onPluginError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly minWidth?: number;
  readonly maxWidth?: number;
}

const DEFAULT_WIDTH = 360;
const KEYBOARD_RESIZE_STEP = 24;

function parseInitialWidth(width: number | string | undefined, fallback = DEFAULT_WIDTH): number {
  const parsed = typeof width === 'string' ? Number.parseFloat(width) : width;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Resizable side panel drawer (`panel.side`) that keeps every `keepMounted: true`
 * panel alive in the DOM via CSS `display: none` / `hidden` so switching tabs or
 * closing the drawer NEVER destroys in-progress form drafts or local React state.
 */
export function SidePanelDrawer({
  panels,
  mountedPanels,
  activePanel,
  pluginContext,
  onSelectPanel,
  onClosePanel,
  onPluginError,
  minWidth = 280,
  maxWidth = 640,
}: SidePanelDrawerProps): ReactNode {
  const labels = useMeetLabels();
  const [customWidth, setCustomWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number; sign: 1 | -1 }>(null);
  // Width while closed, so the panel content does not reflow during the closing transition
  const lastWidthRef = useRef(DEFAULT_WIDTH);
  const tabsRef = useRef<HTMLDivElement>(null);

  const activePanelId = activePanel?.id ?? null;
  // One width for every tab (the widest any panel asks for), so switching tabs never
  // shoves the video stage sideways. A manual resize applies to the whole drawer.
  const currentWidth = activePanel
    ? (customWidth ??
      Math.max(
        parseInitialWidth(activePanel.width),
        ...panels.map((panel) => parseInitialWidth(panel.width)),
      ))
    : lastWidthRef.current;
  lastWidthRef.current = currentWidth;

  const resizeTo = useCallback(
    (width: number) => {
      setCustomWidth(Math.max(minWidth, Math.min(maxWidth, Math.round(width))));
    },
    [minWidth, maxWidth],
  );

  const isRtl = (el: Element) => getComputedStyle(el).direction === 'rtl';

  const handleResizePointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (!activePanel) return;
    ev.preventDefault();
    dragRef.current = {
      startX: ev.clientX,
      startWidth: currentWidth,
      sign: isRtl(ev.currentTarget) ? 1 : -1,
    };
    setResizing(true);
  };

  const handleResizeKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!activePanel || (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')) return;
    ev.preventDefault();
    const grows = (ev.key === 'ArrowLeft') !== isRtl(ev.currentTarget);
    resizeTo(currentWidth + (grows ? KEYBOARD_RESIZE_STEP : -KEYBOARD_RESIZE_STEP));
  };

  useEffect(() => {
    if (!resizing) return;

    const handleMove = (ev: PointerEvent) => {
      const drag = dragRef.current;
      if (drag) resizeTo(drag.startWidth + (ev.clientX - drag.startX) * drag.sign);
    };
    const handleEnd = () => {
      dragRef.current = null;
      setResizing(false);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleEnd);
    window.addEventListener('pointercancel', handleEnd);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleEnd);
      window.removeEventListener('pointercancel', handleEnd);
    };
  }, [resizing, resizeTo]);

  // Tabs scroll when they do not all fit: keep the selected one in view
  useEffect(() => {
    tabsRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activePanelId]);

  // If no panel is mounted at all (neither active nor previously opened keepMounted), render nothing
  if (mountedPanels.length === 0) {
    return null;
  }

  const isDrawerOpen = activePanel !== null;
  const activeTitle = activePanel
    ? builtInTitle(activePanel.pluginId, activePanel.title, labels)
    : null;

  return (
    <aside
      className={cx(
        'meet-drawer',
        isDrawerOpen ? 'meet-drawer--open' : 'meet-drawer--hidden',
        resizing && 'meet-drawer--resizing',
      )}
      style={
        {
          '--meet-drawer-width': `${currentWidth}px`,
          display: isDrawerOpen ? 'flex' : 'none',
        } as CSSProperties
      }
      aria-label={
        activeTitle ? formatMeetLabel(labels.panelName, { title: activeTitle }) : labels.sidePanel
      }
      aria-hidden={!isDrawerOpen}
      data-side-drawer="true"
      data-drawer-open={isDrawerOpen ? 'true' : 'false'}
      data-active-panel-id={activePanelId ?? ''}
    >
      <div
        className="meet-drawer__resizer"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={labels.resizePanel}
        aria-valuenow={currentWidth}
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        onPointerDown={handleResizePointerDown}
        onKeyDown={handleResizeKeyDown}
      />

      <div className="meet-drawer__inner">
        <div className="meet-drawer__header">
          {panels.length > 1 ? (
            <div
              ref={tabsRef}
              className="meet-drawer__tabs"
              role="tablist"
              aria-label={labels.sidePanels}
            >
              {panels.map((panel) => {
                const selected = panel.id === activePanelId;
                return (
                  <button
                    key={panel.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={cx('meet-drawer__tab', selected && 'meet-drawer__tab--active')}
                    data-panel-tab={panel.id}
                    onClick={() => onSelectPanel(panel.id)}
                  >
                    <span>{builtInTitle(panel.pluginId, panel.title, labels)}</span>
                    <Badge value={panel.badgeValue} />
                  </button>
                );
              })}
            </div>
          ) : (
            <h2 className="meet-drawer__title">{activeTitle}</h2>
          )}
          {activePanel?.closable !== false && (
            <button
              type="button"
              className="meet-icon-btn"
              aria-label={labels.closePanel}
              title={labels.closePanel}
              onClick={onClosePanel}
            >
              <XIcon size={18} />
            </button>
          )}
        </div>

        <div className="meet-drawer__body">
          {mountedPanels.map((panel) => {
            const PanelComponent = panel.component as ComponentType<PluginComponentProps>;
            return (
              <div
                key={panel.id}
                role="tabpanel"
                aria-label={builtInTitle(panel.pluginId, panel.title, labels)}
                className="meet-drawer__pane"
                hidden={!panel.isActive}
                style={{ display: panel.isActive ? 'flex' : 'none' }}
                data-panel-id={panel.id}
                data-panel-active={panel.isActive ? 'true' : 'false'}
                data-keep-mounted={panel.keepMounted ? 'true' : 'false'}
              >
                <PluginErrorBoundary
                  pluginId={panel.pluginId}
                  surface={`panel:${panel.id}`}
                  fallback={WebPluginErrorFallback}
                  onError={onPluginError}
                >
                  <PluginComponentRenderer
                    component={PanelComponent}
                    pluginId={panel.pluginId}
                    panelId={panel.id}
                    fallbackCtx={pluginContext}
                  />
                </PluginErrorBoundary>
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}

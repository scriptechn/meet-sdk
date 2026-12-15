import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ErrorInfo,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  PluginErrorBoundary,
  type MeetingPluginContext,
  type PluginComponentProps,
  type ResolvedPanel,
} from '@scriptechn/meet-react-core';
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

function parseInitialWidth(width: number | string | undefined, fallback = 360): number {
  if (typeof width === 'number' && Number.isFinite(width)) {
    return width;
  }
  if (typeof width === 'string') {
    const parsed = Number.parseFloat(width);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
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
  const [customWidths, setCustomWidths] = useState<Record<string, number>>({});
  const [resizing, setResizing] = useState(false);
  const dragStateRef = useRef<{
    panelId: string;
    startX: number;
    startWidth: number;
  } | null>(null);

  const activePanelId = activePanel?.id ?? null;
  const currentWidth = activePanel
    ? (customWidths[activePanel.id] ?? parseInitialWidth(activePanel.width, 360))
    : 360;

  const handleResizePointerDown = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      if (!activePanel) return;
      ev.preventDefault();
      dragStateRef.current = {
        panelId: activePanel.id,
        startX: ev.clientX,
        startWidth: currentWidth,
      };
      setResizing(true);
    },
    [activePanel, currentWidth],
  );

  useEffect(() => {
    if (!resizing) return;

    const handleMove = (ev: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;
      const delta = drag.startX - ev.clientX;
      const nextWidth = Math.max(minWidth, Math.min(maxWidth, Math.round(drag.startWidth + delta)));
      setCustomWidths((prev) => ({
        ...prev,
        [drag.panelId]: nextWidth,
      }));
    };

    const handleUp = () => {
      dragStateRef.current = null;
      setResizing(false);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [resizing, minWidth, maxWidth]);

  // If no panel is mounted at all (neither active nor previously opened keepMounted), render nothing
  if (mountedPanels.length === 0) {
    return null;
  }

  const isDrawerOpen = activePanel !== null;

  return (
    <aside
      className={`meet-drawer ${isDrawerOpen ? 'meet-drawer--open' : 'meet-drawer--hidden'} ${resizing ? 'meet-drawer--resizing' : ''}`}
      style={{
        width: isDrawerOpen ? `${currentWidth}px` : undefined,
        display: isDrawerOpen ? 'flex' : 'none',
      }}
      aria-label={activePanel ? `${activePanel.title} panel` : 'Meeting side panel'}
      aria-hidden={!isDrawerOpen}
      data-side-drawer="true"
      data-drawer-open={isDrawerOpen ? 'true' : 'false'}
      data-active-panel-id={activePanelId ?? ''}
    >
      <div
        className="meet-drawer__resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side panel"
        onPointerDown={handleResizePointerDown}
      />

      <div className="meet-drawer__inner">
        <div className="meet-drawer__header">
          <div className="meet-drawer__tabs" role="tablist" aria-label="Side panels">
            {panels.map((panel) => {
              const selected = panel.id === activePanelId;
              const badge = panel.badgeValue;
              return (
                <button
                  key={panel.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`meet-drawer__tab ${selected ? 'meet-drawer__tab--active' : ''}`}
                  data-panel-tab={panel.id}
                  onClick={() => onSelectPanel(panel.id)}
                >
                  <span>{panel.title}</span>
                  {badge !== null && badge !== undefined && badge !== false && (
                    <span className="meet-badge">{badge === true ? '' : String(badge)}</span>
                  )}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="meet-btn meet-btn--subtle meet-btn--icon meet-btn--sm"
            aria-label="Close panel"
            title="Close panel"
            onClick={onClosePanel}
          >
            ✕
          </button>
        </div>

        <div className="meet-drawer__body">
          {mountedPanels.map((panel) => {
            const PanelComponent = panel.component as ComponentType<PluginComponentProps>;
            return (
              <div
                key={panel.id}
                role="tabpanel"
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
                  <PanelComponent
                    ctx={pluginContext}
                    pluginId={panel.pluginId}
                    panelId={panel.id}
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

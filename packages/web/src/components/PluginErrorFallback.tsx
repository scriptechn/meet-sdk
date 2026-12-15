import type { ReactNode } from 'react';
import type { PluginErrorFallbackProps } from '@scriptechn/meet-react-core';
import { AlertTriangleIcon } from './Icons.js';
import { MeetUiContext } from './MeetUi.js';

/**
 * Default isolated fallback rendered whenever a plugin panel or slot throws.
 * Keeps the active call healthy and lets the user retry the plugin surface.
 *
 * `PluginErrorBoundary` calls this as a plain function, so it must not use hooks:
 * labels come from a context consumer instead.
 */
export function WebPluginErrorFallback({
  pluginId,
  surface,
  error,
  reset,
}: PluginErrorFallbackProps): ReactNode {
  return (
    <MeetUiContext.Consumer>
      {({ labels }) => (
        <div
          className="meet-plugin-error"
          role="alert"
          data-plugin-error-id={pluginId}
          data-plugin-error-surface={surface ?? 'unknown'}
        >
          <div className="meet-plugin-error__header">
            <AlertTriangleIcon size={16} />
            <span className="meet-plugin-error__title">{labels.pluginUnavailable}</span>
            <span className="meet-plugin-error__id">{pluginId}</span>
          </div>
          <p className="meet-plugin-error__message">{error.message || labels.pluginError}</p>
          <button type="button" className="meet-btn meet-btn--subtle meet-btn--sm" onClick={reset}>
            {labels.retry}
          </button>
        </div>
      )}
    </MeetUiContext.Consumer>
  );
}

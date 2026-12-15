import type { ReactNode } from 'react';
import type { PluginErrorFallbackProps } from '@scriptechn/meet-react-core';

/**
 * Default isolated fallback rendered whenever a plugin panel or slot throws.
 * Keeps the active call healthy and lets the user retry the plugin surface.
 */
export function WebPluginErrorFallback({
  pluginId,
  surface,
  error,
  reset,
}: PluginErrorFallbackProps): ReactNode {
  return (
    <div
      className="meet-plugin-error"
      role="alert"
      data-plugin-error-id={pluginId}
      data-plugin-error-surface={surface ?? 'unknown'}
    >
      <div className="meet-plugin-error__header">
        <span className="meet-plugin-error__title">Plugin unavailable</span>
        <span className="meet-plugin-error__id">{pluginId}</span>
      </div>
      <p className="meet-plugin-error__message">
        {error.message || 'An unexpected error occurred in this plugin.'}
      </p>
      <button
        type="button"
        className="meet-btn meet-btn--subtle meet-btn--sm"
        onClick={reset}
      >
        Retry
      </button>
    </div>
  );
}

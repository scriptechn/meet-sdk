import { Component, type ErrorInfo, type ReactNode } from 'react';

export interface PluginErrorFallbackProps {
  readonly pluginId: string;
  readonly surface?: string;
  readonly error: Error;
  readonly reset: () => void;
}

export type PluginErrorFallback =
  | ReactNode
  | ((props: PluginErrorFallbackProps) => ReactNode);

export interface PluginErrorBoundaryProps {
  readonly pluginId: string;
  readonly surface?: string;
  readonly fallback?: PluginErrorFallback;
  readonly onError?: (pluginId: string, error: Error, errorInfo: ErrorInfo) => void;
  readonly resetKeys?: readonly unknown[];
  readonly children?: ReactNode;
}

export interface PluginErrorBoundaryState {
  readonly hasError: boolean;
  readonly error: Error | null;
}

function resetKeysChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === next) return false;
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) {
      return true;
    }
  }
  return false;
}

/**
 * Platform-agnostic React Error Boundary isolating EVERY plugin panel and slot
 * so a throwing plugin component renders a clean fallback and NEVER crashes the active call.
 */
export class PluginErrorBoundary extends Component<
  PluginErrorBoundaryProps,
  PluginErrorBoundaryState
> {
  static getDerivedStateFromError(error: Error): PluginErrorBoundaryState {
    return {
      hasError: true,
      error,
    };
  }

  override state: PluginErrorBoundaryState = {
    hasError: false,
    error: null,
  };

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    try {
      this.props.onError?.(this.props.pluginId, error, errorInfo);
    } catch {
      // Never allow an error reporter callback to crash the boundary
    }
  }

  override componentDidUpdate(prevProps: PluginErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)
    ) {
      this.reset();
    }
  }

  readonly reset = (): void => {
    this.setState({ hasError: false, error: null });
  };

  override render(): ReactNode {
    if (this.state.hasError && this.state.error) {
      const { fallback, pluginId, surface } = this.props;
      if (typeof fallback === 'function') {
        return fallback({
          pluginId,
          surface,
          error: this.state.error,
          reset: this.reset,
        });
      }
      if (fallback !== undefined) {
        return fallback;
      }
      return null;
    }

    return this.props.children ?? null;
  }
}

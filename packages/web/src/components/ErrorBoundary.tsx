import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * Route-level error boundary: a render error in one page shows a recoverable message instead of unmounting the whole
 * app (navigation and session stay usable). Keyed by pathname in Layout, so navigating away resets it.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ui] page crashed', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="card stack" role="alert">
        <strong>This page failed to render.</strong>
        <span className="small muted">{this.state.error.message}</span>
        <div className="row">
          <button onClick={() => this.setState({ error: undefined })}>Try again</button>
        </div>
      </div>
    );
  }
}

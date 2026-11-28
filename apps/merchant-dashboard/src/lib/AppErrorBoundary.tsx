import { Button, EmptyState } from '@storeplix/ui';
import { AlertTriangle } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportRenderError } from './sentry';

interface Props {
  children: ReactNode;
  /** Test seam; defaults to a full page reload. */
  onReload?: () => void;
}

interface State {
  failed: boolean;
}

/**
 * PHASE-9A §3.4: last-resort boundary around the whole app. A render error shows the standard error state (Figma
 * 148:34032 pattern, same copy family as the screen error states) and is reported to Sentry when it is enabled.
 * The error text is never shown: it can carry data from the API.
 */
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    reportRenderError(error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const reload = this.props.onReload ?? (() => window.location.reload());
    return (
      <main className="flex min-h-dvh items-center justify-center bg-surface-canvas px-4">
        <EmptyState
          icon={<AlertTriangle />}
          title="Something went wrong"
          description="This page hit an unexpected error. Reload to continue; your saved work is safe."
          action={<Button onClick={reload}>Reload page</Button>}
        />
      </main>
    );
  }
}

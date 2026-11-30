import { Component, type ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Button, EmptyState } from '../ui/index.ts';

/** Keeps a tab that cannot be loaded or drawn from taking the page down. `resetKey` starts it over. */
export class TabBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: Error | null; at: string }> {
  override state = { error: null as Error | null, at: this.props.resetKey };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  static getDerivedStateFromProps(props: { resetKey: string }, state: { at: string }) {
    return props.resetKey === state.at ? null : { error: null, at: props.resetKey };
  }

  override render() {
    if (this.state.error === null) return this.props.children;
    return (
      <EmptyState icon={<TriangleAlert />} title="Couldn’t show this tab" action={<Button onClick={() => window.location.reload()}>Reload the page</Button>}>
        {this.state.error.message}
      </EmptyState>
    );
  }
}

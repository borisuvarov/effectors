// What a page shows when something it was given breaks it. Documents come
// from strangers: one that trips up a page must not take the whole site down,
// the header and the dock with it.

import { Component, type ReactNode } from 'react';

export class PageFault extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override render() {
    if (this.state.error === null) return this.props.children;
    return (
      <div className="reading" data-testid="page-fault">
        <h1>This page could not be shown</h1>
        <p className="bad">{this.state.error.message}</p>
        <p>
          Something this page was given broke it. The rest of the site still works.{' '}
          <button type="button" className="plain" onClick={() => window.location.reload()}>
            Reload the page
          </button>
        </p>
      </div>
    );
  }
}

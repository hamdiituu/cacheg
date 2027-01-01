import { Component, Fragment, type ReactNode } from 'react';

type Area = 'tab' | 'sidebar' | 'workspace';

export function reportRenderError(error: unknown, area: Area | 'root') {
  // Only built-in class names are safe here. A thrown value can define its own name.
  const type = [TypeError, RangeError, ReferenceError, SyntaxError, URIError, EvalError, AggregateError, DOMException]
    .find((candidate) => error instanceof candidate)?.name ?? 'Error';
  console.error(type, area);
}

export class AreaBoundary extends Component<{ area: Area; children: ReactNode; close?: () => void }, { failed: boolean; revision: number }> {
  override state = { failed: false, revision: 0 };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    reportRenderError(error, this.props.area);
  }

  override render() {
    const { area, close, children } = this.props;
    if (!this.state.failed) return <Fragment key={this.state.revision}>{children}</Fragment>;
    return <div className="area-error">
      <p role="alert">Could not display this {area}.</p>
      <div className="keys-value-actions">
        <button type="button" className="btn" onClick={() => this.setState(({ revision }) => ({ failed: false, revision: revision + 1 }))}>Reload</button>
        {close && <button type="button" className="btn" onClick={close}>Close tab</button>}
      </div>
    </div>;
  }
}

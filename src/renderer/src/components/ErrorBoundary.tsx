import React from 'react'

export interface ErrorBoundaryProps {
  children: React.ReactNode
  /** When set, renders a scoped in-pane recovery card instead of taking over the full window. */
  paneName?: string
  /** Automatically resets a caught pane error whenever this value changes (e.g. selectedThreadId). */
  resetKey?: string | number | null
  /** Optional callback fired when the user clicks "Reload pane". */
  onReset?: () => void
  /** Optional wrapper classes for the pane fallback container. */
  fallbackClassName?: string
  /** Optional inline styles for the pane fallback container. */
  fallbackStyle?: React.CSSProperties
}

interface State {
  hasError: boolean
  message: string
  reloadNonce: number
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, State> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, message: '', reloadNonce: 0 }
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, message: error?.message || 'An unexpected rendering error occurred.' }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const scope = this.props.paneName ? ` (${this.props.paneName})` : ''
    console.error(`[EveryBox] Uncaught UI error${scope}:`, error, info.componentStack)
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState((prev) => ({ hasError: false, message: '', reloadNonce: prev.reloadNonce + 1 }))
    }
  }

  private handleReloadPane = (): void => {
    this.props.onReset?.()
    this.setState((prev) => ({ hasError: false, message: '', reloadNonce: prev.reloadNonce + 1 }))
  }

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.paneName ? (
        <React.Fragment key={this.state.reloadNonce}>{this.props.children}</React.Fragment>
      ) : (
        this.props.children
      )
    }

    if (this.props.paneName) {
      return (
        <div
          role="alert"
          data-error-boundary-pane={this.props.paneName}
          className={
            this.props.fallbackClassName || 'flex min-h-0 flex-1 items-center justify-center p-6'
          }
          style={{
            background: 'var(--bg-main)',
            color: 'var(--text-primary)',
            ...this.props.fallbackStyle
          }}
        >
          <div
            className="w-full max-w-md rounded-2xl border p-5 shadow-xl"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <h2 className="text-[15px] font-semibold">{this.props.paneName} ran into an error</h2>
            <p className="mt-1.5 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              This pane hit an unexpected display error. The rest of EveryBox and your drafts are safe.
            </p>
            <pre
              className="mt-3 max-h-24 overflow-auto rounded-lg border p-2 text-[11px]"
              style={{
                background: 'var(--bg-main)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-muted)'
              }}
            >
              {this.state.message}
            </pre>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={this.handleReloadPane}
                className="rounded-xl px-3.5 py-1.5 text-[12.5px] font-semibold text-white transition hover:brightness-110"
                style={{ background: 'var(--accent-btn)' }}
              >
                Reload pane
              </button>
            </div>
          </div>
        </div>
      )
    }

    return (
      <div
        className="flex h-screen w-screen items-center justify-center p-6"
        style={{ background: 'var(--bg-main)', color: 'var(--text-primary)' }}
      >
        <div
          className="w-full max-w-md rounded-2xl border p-6 shadow-2xl"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
        >
          <h1 className="text-[16px] font-semibold">Something went wrong</h1>
          <p className="mt-2 text-[13px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            EveryBox hit an unexpected view error. Your mail and calendar data are safe.
          </p>
          <pre
            className="mt-3 max-h-28 overflow-auto rounded-lg border p-2.5 text-[11.5px]"
            style={{
              background: 'var(--bg-main)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-muted)'
            }}
          >
            {this.state.message}
          </pre>
          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-xl px-4 py-2 text-[13px] font-semibold text-white transition hover:brightness-110"
              style={{ background: 'var(--accent-btn)' }}
            >
              Reload EveryBox
            </button>
            <button
              type="button"
              onClick={() => this.setState((prev) => ({ hasError: false, message: '', reloadNonce: prev.reloadNonce + 1 }))}
              className="rounded-xl border px-3.5 py-2 text-[13px] font-medium transition hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    )
  }
}

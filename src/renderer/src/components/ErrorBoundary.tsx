import React from 'react'

interface State {
  hasError: boolean
  message: string
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false, message: '' }
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || 'An unexpected rendering error occurred.' }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[EveryBox] Uncaught UI error:', error, info.componentStack)
  }

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children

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
              onClick={() => this.setState({ hasError: false, message: '' })}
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

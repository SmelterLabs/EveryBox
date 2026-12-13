import type { DataUpdateScope } from '../shared/types'

const VALID_DATA_UPDATE_SCOPES = new Set<DataUpdateScope>([
  'mail',
  'counts',
  'folders',
  'reminders',
  'calendar',
  'accounts',
  'habits',
  'autopilot',
  'all'
])

export function isDataUpdateScope(value: unknown): value is DataUpdateScope {
  return typeof value === 'string' && VALID_DATA_UPDATE_SCOPES.has(value as DataUpdateScope)
}

export function normalizeDataUpdateScopes(scopes?: DataUpdateScope | DataUpdateScope[]): DataUpdateScope[] {
  if (typeof scopes === 'string') {
    return isDataUpdateScope(scopes) ? [scopes] : ['all']
  }
  if (!Array.isArray(scopes) || scopes.length === 0) {
    return ['all']
  }
  const valid = scopes.filter(isDataUpdateScope)
  return valid.length > 0 ? valid : ['all']
}

/**
 * Coalesces data-updated invalidation scopes over a fixed delay window (default 150 ms)
 * so rapid bursts of main-process mutations emit a single broadcast containing the union
 * of all invalidated scopes. Empty or omitted scope calls default to `'all'`.
 */
export class DataUpdateBroadcaster {
  private timer: ReturnType<typeof setTimeout> | null = null
  private pendingScopes = new Set<DataUpdateScope>()

  constructor(
    private readonly emit: (scopes: DataUpdateScope[]) => void,
    private readonly delayMs = 150
  ) {}

  schedule(scopes?: DataUpdateScope | DataUpdateScope[]): void {
    const normalized = normalizeDataUpdateScopes(scopes)
    for (const scope of normalized) {
      this.pendingScopes.add(scope)
    }
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      const payload: DataUpdateScope[] =
        this.pendingScopes.size === 0 || this.pendingScopes.has('all')
          ? ['all']
          : Array.from(this.pendingScopes)
      this.pendingScopes.clear()
      this.emit(payload)
    }, this.delayMs)
  }

  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.pendingScopes.clear()
  }
}

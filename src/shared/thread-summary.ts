import type { ThreadAISummary } from './types'

/**
 * The text of an AI summary, taken from an answer whose shape nothing guarantees: anything that is
 * not text is left out, so a screen that shows a summary never meets an object or a missing list.
 */
export function summaryText(raw: unknown): Pick<ThreadAISummary, 'gist' | 'actionItems' | 'keyDates'> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const lines = (value: unknown): string[] =>
    (Array.isArray(value) ? value : [])
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      .slice(0, 20)
      .map((item) => item.slice(0, 500))
  return {
    gist: typeof r.gist === 'string' ? r.gist.slice(0, 2000) : '',
    actionItems: lines(r.actionItems),
    keyDates: lines(r.keyDates)
  }
}

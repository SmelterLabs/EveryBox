import type { AISettings } from './types'

/**
 * Single source of truth for whether an AI provider is configured.
 * Used by both main-process AI handlers and renderer UI surfaces.
 */
export function isAIUnconfigured(ai?: AISettings | null): boolean {
  if (!ai) return true
  if (ai.provider === 'unconfigured') return true
  if (ai.provider === 'local-openai' && !ai.localOpenAiUrl?.trim() && !ai.localOpenAiModel?.trim()) {
    return true
  }
  return false
}

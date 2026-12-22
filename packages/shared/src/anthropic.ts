// How EveryBox talks to the Claude API with a person's own key, shared by desktop and mobile.

export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages'
export const ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-5-6'
export const ANTHROPIC_FAST_MODEL = 'claude-haiku-5-5'

// Models Anthropic has switched off: every request to one fails, so a saved choice moves to its replacement.
const RETIRED_MODELS = new Map([
  ['claude-sonnet-4-5', ANTHROPIC_DEFAULT_MODEL],
  ['claude-sonnet-4-5-20250929', ANTHROPIC_DEFAULT_MODEL]
])

export function currentAnthropicModel(model: string): string {
  const id = model.trim()
  return RETIRED_MODELS.get(id) ?? id
}

// Claude 5 and later think before they answer unless told otherwise, and some cannot be told otherwise.
// Older models neither think by default nor all accept an effort level.
function thinksByDefault(model: string): boolean {
  const major = /^claude-[a-z]+-(\d+)(?:-|$)/.exec(model)?.[1]
  return major !== undefined && Number(major) >= 5
}

// Models for which Anthropic can answer a declined request with another model.
const REFUSAL_FALLBACK_RE = /^claude-(?:fable-5-[12]|opus-5(?:-[56])?|sonnet-5-[56])$/

// Thinking counts toward max_tokens, so it gets room of its own on top of the answer's.
const THINKING_ROOM_TOKENS = 4096
// The same text is about 30% more tokens on Claude 5 than on the models the answer sizes were set for.
const TOKENIZER_GROWTH = 1.35

export interface AnthropicRequest {
  apiKey: string
  model: string
  /** Room for the answer itself; thinking is added on top. */
  answerTokens: number
  system: string
  content: unknown
  stream?: boolean
}

export function buildAnthropicRequest(req: AnthropicRequest): {
  headers: Record<string, string>
  body: string
} {
  const thinks = thinksByDefault(req.model)
  const canFallBack = REFUSAL_FALLBACK_RE.test(req.model)
  return {
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': req.apiKey,
      'anthropic-version': '2023-06-01',
      ...(canFallBack ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {})
    },
    body: JSON.stringify({
      model: req.model,
      max_tokens: thinks ? Math.ceil(req.answerTokens * TOKENIZER_GROWTH) + THINKING_ROOM_TOKENS : req.answerTokens,
      // Short email jobs with someone waiting: the lowest level keeps replies quick and cheap.
      ...(thinks ? { output_config: { effort: 'low' } } : {}),
      ...(canFallBack ? { fallbacks: 'default' } : {}),
      ...(req.stream ? { stream: true } : {}),
      system: req.system,
      messages: [{ role: 'user', content: req.content }]
    })
  }
}

// Text is picked by block type: a response can open with thinking blocks, and has more than one text
// block when a second model finished the answer.
export function anthropicText(message: { content?: unknown }): string {
  if (!Array.isArray(message.content)) return ''
  return (message.content as { type?: string; text?: string }[])
    .map((block) => (block?.type === 'text' ? block.text || '' : ''))
    .join('')
}

export interface AnthropicFailure {
  message: string
  /** False when the same request would be declined again. */
  retryable: boolean
}

// Why a successful response holds no usable answer, or null when it does. An empty answer must never pass
// for a real one: a yes/no question would silently read it as "no".
export function anthropicFailure(stopReason: string | null | undefined, text: string): AnthropicFailure | null {
  if (stopReason === 'refusal') {
    return { message: 'Claude declined to answer this request.', retryable: false }
  }
  if (text.trim()) return null
  return stopReason === 'max_tokens'
    ? { message: 'Claude ran out of room before it could answer. Please try again.', retryable: true }
    : { message: 'Claude returned an empty answer. Please try again.', retryable: true }
}

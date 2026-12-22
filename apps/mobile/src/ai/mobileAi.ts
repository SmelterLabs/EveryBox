import {
  ANTHROPIC_FAST_MODEL,
  ANTHROPIC_MESSAGES_URL,
  anthropicFailure,
  anthropicText,
  buildAnthropicRequest,
  currentAnthropicModel
} from '@everybox/shared'
import { deleteSecret, getSecret, setSecret } from '../../modules/everybox-mail-native/src'
import type { MobileThreadItem, VoiceToneKey } from '../data/demoData'

export type MobileAiProvider = 'off' | 'local-openai' | 'anthropic' | 'gemini' | 'openai' | 'xai'

export interface MobileAiConfig {
  provider: MobileAiProvider
  model: string
  endpointUrl: string
}

export const DEFAULT_AI_CONFIG: MobileAiConfig = {
  provider: 'off',
  model: '',
  // Left empty so mail is never sent to a LAN address the user did not type
  endpointUrl: ''
}

export const AI_PROVIDER_DEFAULTS: Record<
  Exclude<MobileAiProvider, 'off'>,
  { label: string; defaultModel: string; needsKey: boolean; needsUrl?: boolean; hint: string }
> = {
  'local-openai': {
    label: 'Local / LAN Server',
    defaultModel: 'qwen2.5:7b',
    needsKey: false,
    needsUrl: true,
    hint: '$0 private — connect to your own Ollama, LM Studio, or LAN/VPN OpenAI-compatible server.'
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    defaultModel: ANTHROPIC_FAST_MODEL,
    needsKey: true,
    hint: 'Direct device-to-Anthropic HTTPS with your own API key stored in Android Keystore.'
  },
  gemini: {
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    needsKey: true,
    hint: 'Direct device-to-Gemini HTTPS with your own API key stored in Android Keystore.'
  },
  openai: {
    label: 'OpenAI',
    defaultModel: 'gpt-4o-mini',
    needsKey: true,
    hint: 'Direct device-to-OpenAI HTTPS with your own API key stored in Android Keystore.'
  },
  xai: {
    label: 'xAI (Grok)',
    defaultModel: 'grok-3-mini',
    needsKey: true,
    hint: 'Direct device-to-xAI HTTPS with your own API key stored in Android Keystore.'
  }
}

export function aiSecretKey(provider: MobileAiProvider): string {
  return `ai_api_key:${provider}`
}

export async function saveAiApiKey(provider: MobileAiProvider, apiKey: string): Promise<void> {
  if (provider === 'off') return
  const trimmed = apiKey.trim()
  if (!trimmed) {
    await deleteSecret(aiSecretKey(provider))
    return
  }
  await setSecret(aiSecretKey(provider), trimmed)
}

export async function hasAiApiKey(provider: MobileAiProvider): Promise<boolean> {
  if (provider === 'off' || provider === 'local-openai') return true
  const val = await getSecret(aiSecretKey(provider))
  return Boolean(val && val.trim().length > 0)
}

const AI_REQUEST_TIMEOUT_MS = 25_000

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = AI_REQUEST_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('AI request timed out')
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function runCompletion(
  config: MobileAiConfig,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  if (config.provider === 'off') {
    throw new Error('Private AI is turned off in Settings.')
  }

  const meta = AI_PROVIDER_DEFAULTS[config.provider]
  const model = config.model.trim() || meta.defaultModel
  const apiKey = meta.needsKey ? await getSecret(aiSecretKey(config.provider)) : null

  if (meta.needsKey && !apiKey) {
    throw new Error(`Add your ${meta.label} API key in Settings › Private AI.`)
  }

  if (config.provider === 'anthropic') {
    const resp = await fetchWithTimeout(ANTHROPIC_MESSAGES_URL, {
      method: 'POST',
      ...buildAnthropicRequest({
        apiKey: apiKey!,
        model: currentAnthropicModel(model),
        answerTokens: 600,
        system: systemPrompt,
        content: userPrompt
      })
    })
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '')
      throw new Error(`Anthropic ${resp.status}: ${txt.slice(0, 140)}`)
    }
    const data = (await resp.json()) as { content?: unknown; stop_reason?: string }
    const text = anthropicText(data).trim()
    const failure = anthropicFailure(data.stop_reason, text)
    if (failure) throw new Error(failure.message)
    return text
  }

  if (config.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey!,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }]
      })
    })
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '')
      throw new Error(`Gemini ${resp.status}: ${txt.slice(0, 140)}`)
    }
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
    }
    return (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim()
  }

  // OpenAI, xAI, or Local OpenAI-compatible server
  const baseUrl =
    config.provider === 'openai'
      ? 'https://api.openai.com/v1'
      : config.provider === 'xai'
        ? 'https://api.x.ai/v1'
        : config.endpointUrl.trim().replace(/\/+$/, '')

  if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
    throw new Error('Enter a valid http:// or https:// endpoint URL in Settings › Private AI.')
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const resp = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.3,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  })
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '')
    throw new Error(`AI endpoint ${resp.status}: ${txt.slice(0, 140)}`)
  }
  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>
  }
  return (data.choices?.[0]?.message?.content || '').trim()
}

function buildThreadTranscript(thread: MobileThreadItem): string {
  const recent = thread.messages.slice(-4)
  return recent
    .map(
      (m) =>
        `From: ${m.fromName} <${m.fromEmail}>\nDate: ${m.dateLabel} ${m.timeLabel}\n${m.body.slice(0, 1500)}`
    )
    .join('\n---\n')
}

export async function summarizeThreadAi(
  config: MobileAiConfig,
  thread: MobileThreadItem
): Promise<string> {
  const sys =
    'You summarize email threads concisely in 2-3 short bullet points plus any clear action item or deadline. Plain text only, no markdown headers.'
  const user = `Subject: ${thread.subject}\n\n${buildThreadTranscript(thread)}`
  return runCompletion(config, sys, user)
}

export async function draftThreadReplyAi(
  config: MobileAiConfig,
  thread: MobileThreadItem,
  tone: VoiceToneKey
): Promise<string> {
  const toneGuide: Record<VoiceToneKey, string> = {
    colleague: 'Clear, natural, friendly colleague tone.',
    executive: 'Crisp, direct, concise executive tone (2-4 sentences max).',
    personal: 'Warm, appreciative, conversational tone.'
  }
  const sys = `Write a ready-to-send email reply body only (no subject line, no extra commentary). Tone: ${toneGuide[tone]}`
  const user = `Account: ${thread.accountName} <${thread.accountEmail}>\nSubject: ${thread.subject}\n\n${buildThreadTranscript(thread)}`
  return runCompletion(config, sys, user)
}

export async function rewriteDraftAi(
  config: MobileAiConfig,
  draftText: string,
  tone: 'polish' | 'shorter' | 'warmer' | 'executive'
): Promise<string> {
  const instructions: Record<typeof tone, string> = {
    polish: 'Polish grammar, clarity, and flow while keeping the exact meaning and intent.',
    shorter: 'Make this email significantly shorter and tighter without losing key details.',
    warmer: 'Make this email warmer, friendlier, and more approachable.',
    executive: 'Rewrite in a crisp, direct executive style.'
  }
  const sys = `Rewrite the user's email draft. Return ONLY the rewritten email body with no preamble. Instruction: ${instructions[tone]}`
  return runCompletion(config, sys, draftText.slice(0, 4000))
}

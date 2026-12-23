import { ollamaCloudModelInUse } from '../ai/provider'
import type { AISettings, AppSettings } from '../../shared/types'

/** Asks the person in a native dialog, which the page cannot answer for them. */
export type AskPerson = (opts: { message: string; detail: string; confirmLabel: string }) => Promise<boolean>

/**
 * Any program or user on this computer can answer on the ports local AI servers use, so one that was
 * found, not typed in, gets mail only after the person has seen what it is.
 */
export function confirmLocalAi(picked: { ai: AISettings; providerLabel: string }, ask: AskPerson): Promise<boolean> {
  const { provider, ollamaUrl, lmStudioUrl, localOpenAiUrl } = picked.ai
  const address = provider === 'ollama' ? ollamaUrl : provider === 'lmstudio' ? lmStudioUrl : localOpenAiUrl
  return ask({
    message: `Use ${picked.providerLabel} for private AI?`,
    detail: `EveryBox found this AI server on your computer at ${address}. It will be sent the text of your emails to sort, summarize and draft replies. Only continue if you or someone you trust set it up. You can change this in Settings.`,
    confirmLabel: 'Use this server'
  })
}

const OLLAMA_CLOUD_REFUSED_KV = 'ollama_cloud_refused'
let askingAboutOllamaCloud = false

/**
 * An Ollama cloud model may be in the settings from a version that did not ask about it. Without a yes it gets no
 * mail, so background sorting would stop without a word: the person is asked once. True when they agreed.
 */
export async function askAboutSavedOllamaCloudModel(
  db: {
    getSettings(): AppSettings
    saveSettings(settings: AppSettings): void
    getRawKv(key: string): string | null
    setRawKv(key: string, value: string): void
  },
  ask: AskPerson
): Promise<boolean> {
  const unanswered = (): string | undefined => {
    const { ai } = db.getSettings()
    const model = ollamaCloudModelInUse(ai)
    return model && model !== ai.ollamaCloudApproved && model !== db.getRawKv(OLLAMA_CLOUD_REFUSED_KV) ? model : undefined
  }
  const model = unanswered()
  if (!model || askingAboutOllamaCloud) return false
  askingAboutOllamaCloud = true
  const yes = await ask({
    message: `Send email content to Ollama's cloud service (${model})?`,
    detail:
      "The Ollama model chosen in Settings runs in Ollama's cloud, not on this computer. EveryBox would send it the text of your emails to sort, summarize and draft replies. Until you agree, it gets no email. You can choose another model in Settings › AI Providers.",
    confirmLabel: 'Use cloud AI'
  }).finally(() => (askingAboutOllamaCloud = false))
  // Settings may have changed while the question was open
  if (unanswered() !== model) return false
  const settings = db.getSettings()
  if (yes) db.saveSettings({ ...settings, ai: { ...settings.ai, ollamaCloudApproved: model } })
  else db.setRawKv(OLLAMA_CLOUD_REFUSED_KV, model)
  return yes
}

/**
 * Agents were allowed to read the accounts there were at the time. A new one is kept from them until the
 * person says otherwise.
 */
export async function shareNewAccountWithAgents(
  db: { getSettings(): AppSettings; saveSettings(settings: AppSettings): void },
  account: { id: string; email: string },
  ask: AskPerson
): Promise<void> {
  const setHidden = (hide: boolean): void => {
    const settings = db.getSettings()
    const others = (settings.mcp.hiddenAccountIds || []).filter((id) => id !== account.id)
    db.saveSettings({ ...settings, mcp: { ...settings.mcp, hiddenAccountIds: hide ? [...others, account.id] : others } })
  }
  const { mcp } = db.getSettings()
  if (!mcp.enabled || mcp.hiddenAccountIds?.includes(account.id)) return
  setHidden(true)
  const yes = await ask({
    message: `Let local AI agents (MCP) read ${account.email} too?`,
    detail:
      'Access for AI agents on this computer is turned on. If you allow it, they can also read the mail and calendar of this account. If you cancel, the account works as usual and stays hidden from agents. To be asked again, remove the account and add it once more.',
    confirmLabel: 'Allow access'
  })
  if (yes) setHidden(false)
}

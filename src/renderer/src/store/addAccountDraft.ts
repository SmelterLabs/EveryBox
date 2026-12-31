import { create } from 'zustand'
import type { AccountCheckResult } from '../../../shared/types'

export type AddAccountStep = 'email' | 'google' | 'microsoft' | 'outlook' | 'password' | 'manual'

export type AddAccountSource =
  | 'preset'
  | 'dns'
  | 'manual'
  | 'google-app-password'
  | 'google-mx'
  | 'microsoft-mx'
  | null

export interface AddAccountConnectionResult {
  accountId: string
  email: string
  checks: AccountCheckResult[]
}

export interface AddAccountDraftData {
  step: AddAccountStep
  email: string
  /** Kept in memory only; never persisted to disk or web storage. */
  password: string
  name: string
  imapHost: string
  imapPort: number
  imapSecure: boolean
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
  smtpSeparateAuth: boolean
  smtpUsername: string
  /** Kept in memory only; never persisted to disk or web storage. */
  smtpPassword: string
  caldavUrl: string
  caldavUsername: string
  /** Kept in memory only; never persisted to disk or web storage. */
  caldavPassword: string
  icsFeedUrl: string
  presetId: string | null
  source: AddAccountSource
  resolvedDomain: string | null
  moreSettingsOpen: boolean
  /** Holds the Welcome screen open while setup checks finish and show their result list. */
  holdWelcome: boolean
  /** Most recent setup check results shown on the form right after connecting. */
  connectionResult: AddAccountConnectionResult | null
}

export interface AddAccountDraftStore extends AddAccountDraftData {
  patch: (partial: Partial<AddAccountDraftData>) => void
  setStep: (step: AddAccountStep) => void
  clearConnectionResult: () => void
  reset: () => void
}

const INITIAL_DRAFT: AddAccountDraftData = {
  step: 'email',
  email: '',
  password: '',
  name: '',
  imapHost: '',
  imapPort: 993,
  imapSecure: true,
  smtpHost: '',
  smtpPort: 465,
  smtpSecure: true,
  smtpSeparateAuth: false,
  smtpUsername: '',
  smtpPassword: '',
  caldavUrl: '',
  caldavUsername: '',
  caldavPassword: '',
  icsFeedUrl: '',
  presetId: null,
  source: null,
  resolvedDomain: null,
  moreSettingsOpen: false,
  holdWelcome: false,
  connectionResult: null
}

/**
 * In-memory draft for the shared add-account flow.
 * Survives going back or closing Settings; cleared as soon as an account connects or the app exits.
 */
export const useAddAccountDraft = create<AddAccountDraftStore>((set) => ({
  ...INITIAL_DRAFT,
  patch: (partial) => set((state) => ({ ...state, ...partial })),
  setStep: (step) => set({ step }),
  clearConnectionResult: () => set({ connectionResult: null, holdWelcome: false }),
  reset: () => set({ ...INITIAL_DRAFT })
}))

import React from 'react'
import type { Account, AppSettings } from '../../../../shared/types'
import { PrivacySettingsSection } from './PrivacySettings'
import { SenderRulesList } from './SenderRulesList'
import type { UpdateAndSaveFn } from './types'

interface PrivacyTabProps {
  draft: AppSettings
  accounts?: Pick<Account, 'id' | 'provider' | 'name' | 'email'>[]
  updateAndSave: UpdateAndSaveFn
}

export const PrivacyTab: React.FC<PrivacyTabProps> = ({ draft, accounts = [], updateAndSave }) => {
  return (
    <div className="space-y-4">
      <PrivacySettingsSection
        privacy={draft.privacy}
        accounts={accounts}
        onChange={(nextPrivacy) =>
          void updateAndSave({
            ...draft,
            privacy: nextPrivacy
          })
        }
      />
      <SenderRulesList />
    </div>
  )
}

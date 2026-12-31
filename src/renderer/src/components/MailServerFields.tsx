import React from 'react'
import { ToggleSwitch } from './settings/ToggleSwitch'

export interface MailServerValues {
  name: string
  imapHost: string
  imapPort: number
  imapSecure: boolean
  smtpHost: string
  smtpPort: number
  smtpSecure: boolean
  smtpSeparateAuth: boolean
  smtpUsername: string
  smtpPassword: string
  caldavUrl: string
  caldavUsername: string
  caldavPassword: string
  icsFeedUrl: string
}

export const ACCOUNT_INPUT_CLASS =
  'w-full rounded-lg border px-3 py-2 text-[12.5px] outline-none transition focus:border-[var(--accent)] placeholder:text-[var(--text-muted)]'

export const ACCOUNT_INPUT_STYLE: React.CSSProperties = {
  background: 'var(--bg-main)',
  borderColor: 'var(--border-strong)',
  color: 'var(--text-primary)'
}

export const ACCOUNT_ALERT_STYLE: React.CSSProperties = {
  background: 'var(--danger-soft)',
  borderColor: 'var(--danger)',
  color: 'var(--danger)'
}

/** Pairs standard incoming/outgoing ports with their default encryption mode. */
export function patchImapPort(raw: string): Partial<MailServerValues> {
  const port = Number(raw) || 0
  if (port === 143) return { imapPort: port, imapSecure: false }
  if (port === 993) return { imapPort: port, imapSecure: true }
  return { imapPort: port }
}

export function patchSmtpPort(raw: string): Partial<MailServerValues> {
  const port = Number(raw) || 0
  if (port === 587) return { smtpPort: port, smtpSecure: false }
  if (port === 465) return { smtpPort: port, smtpSecure: true }
  return { smtpPort: port }
}

export function patchImapSecurity(currentPort: number, secure: boolean): Partial<MailServerValues> {
  const nextPort =
    secure && currentPort === 143 ? 993 : !secure && currentPort === 993 ? 143 : currentPort
  return { imapSecure: secure, imapPort: nextPort }
}

export function patchSmtpSecurity(currentPort: number, secure: boolean): Partial<MailServerValues> {
  const nextPort =
    secure && currentPort === 587 ? 465 : !secure && currentPort === 465 ? 587 : currentPort
  return { smtpSecure: secure, smtpPort: nextPort }
}

interface ServerHostFieldsProps {
  idPrefix: string
  imapHost: string
  smtpHost: string
  onChange: (patch: Partial<MailServerValues>) => void
  imapInputRef?: React.RefObject<HTMLInputElement | null>
  required?: boolean
  showExplanations?: boolean
}

/** Shared Incoming (IMAP) and Outgoing (SMTP) server name fields with plain-English explanations. */
export const MailServerHostFields: React.FC<ServerHostFieldsProps> = ({
  idPrefix,
  imapHost,
  smtpHost,
  onChange,
  imapInputRef,
  required = true,
  showExplanations = true
}) => {
  const imapHostId = `${idPrefix}-imap-host`
  const smtpHostId = `${idPrefix}-smtp-host`
  return (
    <div className={showExplanations ? 'space-y-3' : 'grid grid-cols-1 gap-2.5 sm:grid-cols-2'}>
      <div className="space-y-1">
        <label
          htmlFor={imapHostId}
          className={showExplanations ? 'block text-[12px] font-medium' : 'block text-[11.5px] font-medium'}
          style={{ color: showExplanations ? 'var(--text-primary)' : 'var(--text-secondary)' }}
        >
          Incoming server (IMAP)
        </label>
        {showExplanations && (
          <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Where EveryBox checks for new mail (often starts with imap. or mail.).
          </p>
        )}
        <input
          ref={imapInputRef}
          id={imapHostId}
          type="text"
          required={required}
          value={imapHost}
          onChange={(e) => onChange({ imapHost: e.target.value })}
          placeholder="imap.example.com"
          aria-label="Incoming server (IMAP)"
          className={ACCOUNT_INPUT_CLASS}
          style={ACCOUNT_INPUT_STYLE}
        />
      </div>

      <div className="space-y-1">
        <label
          htmlFor={smtpHostId}
          className={showExplanations ? 'block text-[12px] font-medium' : 'block text-[11.5px] font-medium'}
          style={{ color: showExplanations ? 'var(--text-primary)' : 'var(--text-secondary)' }}
        >
          Outgoing server (SMTP)
        </label>
        {showExplanations && (
          <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            Where EveryBox sends mail you write (often starts with smtp. or mail.).
          </p>
        )}
        <input
          id={smtpHostId}
          type="text"
          required={required}
          value={smtpHost}
          onChange={(e) => onChange({ smtpHost: e.target.value })}
          placeholder="smtp.example.com"
          aria-label="Outgoing server (SMTP)"
          className={ACCOUNT_INPUT_CLASS}
          style={ACCOUNT_INPUT_STYLE}
        />
      </div>
    </div>
  )
}

interface MailServerAdvancedFieldsProps {
  idPrefix: string
  values: MailServerValues
  onChange: (patch: Partial<MailServerValues>) => void
  /** Include display name input inside this group (Add form puts it under More settings; Edit shows it at top). */
  includeAccountName?: boolean
  /** Include server host inputs inside this group (used when hosts are collapsed on known presets). */
  includeServerHosts?: boolean
  /** Edit mode shows "Leave empty to keep the current one" on optional password fields. */
  isEditMode?: boolean
}

/** Shared ports, security, separate sending credentials, calendar address (CalDAV), and calendar feed (ICS) fields. */
export const MailServerAdvancedFields: React.FC<MailServerAdvancedFieldsProps> = ({
  idPrefix,
  values,
  onChange,
  includeAccountName = false,
  includeServerHosts = false,
  isEditMode = false
}) => {
  const accountNameId = `${idPrefix}-account-name`
  const imapPortId = `${idPrefix}-imap-port`
  const imapSecurityId = `${idPrefix}-imap-security`
  const smtpPortId = `${idPrefix}-smtp-port`
  const smtpSecurityId = `${idPrefix}-smtp-security`
  const smtpUserId = `${idPrefix}-smtp-user`
  const smtpPassId = `${idPrefix}-smtp-pass`
  const caldavUrlId = `${idPrefix}-caldav-url`
  const caldavUserId = `${idPrefix}-caldav-user`
  const caldavPassId = `${idPrefix}-caldav-pass`
  const icsFeedId = `${idPrefix}-ics-feed`

  return (
    <div className="space-y-3">
      {includeAccountName && (
        <div className="space-y-1">
          <label
            htmlFor={accountNameId}
            className="block text-[11.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            Account name (optional)
          </label>
          <input
            id={accountNameId}
            type="text"
            value={values.name}
            onChange={(e) => onChange({ name: e.target.value })}
            placeholder="Work or Personal"
            aria-label="Account name"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          />
        </div>
      )}

      {includeServerHosts && (
        <MailServerHostFields
          idPrefix={`${idPrefix}-adv`}
          imapHost={values.imapHost}
          smtpHost={values.smtpHost}
          onChange={onChange}
          required={false}
          showExplanations={false}
        />
      )}

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <label
            htmlFor={imapPortId}
            className="block text-[11.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            Incoming port (IMAP)
          </label>
          <input
            id={imapPortId}
            type="number"
            min={1}
            max={65535}
            value={values.imapPort}
            onChange={(e) => onChange(patchImapPort(e.target.value))}
            aria-label="Incoming port"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          />
        </div>
        <div className="space-y-1">
          <label
            htmlFor={imapSecurityId}
            className="block text-[11.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            Incoming security
          </label>
          <select
            id={imapSecurityId}
            value={values.imapSecure ? 'ssl' : 'starttls'}
            onChange={(e) => onChange(patchImapSecurity(values.imapPort, e.target.value === 'ssl'))}
            aria-label="Incoming security"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          >
            <option value="ssl">Encrypted (SSL/TLS)</option>
            <option value="starttls">Upgrade to encrypted (STARTTLS)</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <label
            htmlFor={smtpPortId}
            className="block text-[11.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            Outgoing port (SMTP)
          </label>
          <input
            id={smtpPortId}
            type="number"
            min={1}
            max={65535}
            value={values.smtpPort}
            onChange={(e) => onChange(patchSmtpPort(e.target.value))}
            aria-label="Outgoing port"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          />
        </div>
        <div className="space-y-1">
          <label
            htmlFor={smtpSecurityId}
            className="block text-[11.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            Outgoing security
          </label>
          <select
            id={smtpSecurityId}
            value={values.smtpSecure ? 'ssl' : 'starttls'}
            onChange={(e) => onChange(patchSmtpSecurity(values.smtpPort, e.target.value === 'ssl'))}
            aria-label="Outgoing security"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          >
            <option value="ssl">Encrypted (SSL/TLS)</option>
            <option value="starttls">Upgrade to encrypted (STARTTLS)</option>
          </select>
        </div>
      </div>

      {/* Separate sending credentials */}
      <div className="space-y-2 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
            Use a different username or password for sending
          </span>
          <ToggleSwitch
            checked={values.smtpSeparateAuth}
            ariaLabel="Use a different username or password for sending"
            testId={isEditMode ? 'edit-separate-smtp-auth-toggle' : 'separate-smtp-auth-toggle'}
            onChange={(checked) => onChange({ smtpSeparateAuth: checked })}
          />
        </div>
        {values.smtpSeparateAuth && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <label
                htmlFor={smtpUserId}
                className="block text-[11.5px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                Sending username
              </label>
              <input
                id={smtpUserId}
                type="text"
                value={values.smtpUsername}
                onChange={(e) => onChange({ smtpUsername: e.target.value })}
                placeholder="name@example.com"
                aria-label="Sending username"
                className={ACCOUNT_INPUT_CLASS}
                style={ACCOUNT_INPUT_STYLE}
              />
            </div>
            <div className="space-y-1">
              <label
                htmlFor={smtpPassId}
                className="block text-[11.5px] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                Sending password
              </label>
              <input
                id={smtpPassId}
                type="password"
                value={values.smtpPassword}
                onChange={(e) => onChange({ smtpPassword: e.target.value })}
                placeholder={isEditMode ? 'Leave empty to keep the current one' : 'Sending password'}
                aria-label="Sending password"
                className={ACCOUNT_INPUT_CLASS}
                style={ACCOUNT_INPUT_STYLE}
              />
            </div>
          </div>
        )}
      </div>

      {/* Calendar address & feed */}
      <div className="space-y-2.5 border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="space-y-1">
          <label
            htmlFor={caldavUrlId}
            className="block text-[11.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            Calendar address (CalDAV)
          </label>
          <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            Optional address from your mail provider for two-way calendar sync.
          </p>
          <input
            id={caldavUrlId}
            type="text"
            value={values.caldavUrl}
            onChange={(e) => onChange({ caldavUrl: e.target.value })}
            placeholder="https://caldav.example.com"
            aria-label="Calendar address (CalDAV)"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          />
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <label
              htmlFor={caldavUserId}
              className="block text-[11.5px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              Calendar username (optional)
            </label>
            <input
              id={caldavUserId}
              type="text"
              value={values.caldavUsername}
              onChange={(e) => onChange({ caldavUsername: e.target.value })}
              placeholder="Same as email if blank"
              aria-label="Calendar username"
              className={ACCOUNT_INPUT_CLASS}
              style={ACCOUNT_INPUT_STYLE}
            />
          </div>
          <div className="space-y-1">
            <label
              htmlFor={caldavPassId}
              className="block text-[11.5px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              Calendar password (optional)
            </label>
            <input
              id={caldavPassId}
              type="password"
              value={values.caldavPassword}
              onChange={(e) => onChange({ caldavPassword: e.target.value })}
              placeholder={isEditMode ? 'Leave empty to keep the current one' : 'Same as mail if blank'}
              aria-label="Calendar password"
              className={ACCOUNT_INPUT_CLASS}
              style={ACCOUNT_INPUT_STYLE}
            />
          </div>
        </div>

        <div className="space-y-1">
          <label
            htmlFor={icsFeedId}
            className="block text-[11.5px] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            Calendar feed (ICS)
          </label>
          <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            Optional read-only web address for a shared calendar.
          </p>
          <input
            id={icsFeedId}
            type="text"
            value={values.icsFeedUrl}
            onChange={(e) => onChange({ icsFeedUrl: e.target.value })}
            placeholder="https://example.com/calendar.ics"
            aria-label="Calendar feed (ICS)"
            className={ACCOUNT_INPUT_CLASS}
            style={ACCOUNT_INPUT_STYLE}
          />
        </div>
      </div>
    </div>
  )
}

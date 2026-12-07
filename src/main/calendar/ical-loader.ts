import { createRequire } from 'module'
import type ICALNamespace from 'ical.js'

type IcalModule = typeof ICALNamespace

let cachedIcal: IcalModule | null = null

// Lazy-loads `ical.js` on first ICS/CalDAV parse instead of paying its parse cost during app startup.
export function getIcal(): IcalModule {
  if (!cachedIcal) {
    const req = createRequire(import.meta.url)
    const loaded = req('ical.js') as IcalModule & { default?: IcalModule }
    cachedIcal = loaded.default ?? loaded
  }
  return cachedIcal
}

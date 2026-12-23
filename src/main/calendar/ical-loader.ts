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
    limitRecurrence(cachedIcal)
  }
  return cachedIcal
}

// Steps and time ical.js may take over the dates of one event
const MAX_RECUR_STEPS = 20_000
const MAX_RECUR_MS = 250
// Largest INTERVAL a repeat rule may have; a longer stride is walked month by month in one call
const MAX_RECUR_INTERVAL = 1_000_000
const MAX_ZONE_YEAR = 2200
const MAX_PARAMETERS_PER_LINE = 1000

// ical.js looks for the next occurrence in loops that end only when a date matches the rule, so a
// rule that can never match (February 30), matches very rarely or takes endless strides spins
// inside a single call. The same rules also describe when a time zone changes, and those are
// expanded when a date in that zone is converted. Every such loop passes through one of the
// methods below; each call spends from the budget withinRecurLimits sets, and throws when it is gone.
// increment_monthday walks its stride one day at a time in a single call, so it pays by the month.
let stepsLeft = Infinity
let deadline = Infinity
function limitRecurrence(ical: IcalModule): void {
  const proto = ical.RecurIterator.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
  for (const name of ['check_contracting_rules', 'expand_year_days', 'increment_month', 'increment_monthday']) {
    const original = proto[name]
    proto[name] = function (this: unknown, ...args: unknown[]) {
      stepsLeft -= name === 'increment_monthday' ? Number(args[0]) / 30 : 1
      if (stepsLeft < 0 || Date.now() > deadline) throw new Error('These calendar dates take too long to work out')
      return original.apply(this, args)
    }
  }
  // Every part of a time zone is gone through again for each later year a date asks for
  const zone = ical.Timezone.prototype as unknown as Record<string, (...args: unknown[]) => unknown>
  const expandComponent = zone._expandComponent
  zone._expandComponent = function (this: unknown, ...args: unknown[]) {
    stepsLeft -= 1
    if (stepsLeft < 0 || Date.now() > deadline) throw new Error('These calendar dates take too long to work out')
    return expandComponent.apply(this, args)
  }
  // Zone changes past this year repeat the last known ones, so one event dated 9999 costs nothing. When a zone
  // cannot be worked out in time its list is put back as it was: half a list gives the wrong hour.
  const ensureCoverage = zone._ensureCoverage
  zone._ensureCoverage = function (this: { changes: unknown[] }, year: unknown) {
    const known = this.changes.length
    try {
      return ensureCoverage.call(this, Math.min(Number(year), MAX_ZONE_YEAR))
    } catch (err) {
      this.changes.length = known
      throw err
    }
  }
  limitLookups(ical)
  const { init } = proto
  proto.init = function (this: { rule: { interval: number } }) {
    if (this.rule.interval > MAX_RECUR_INTERVAL) throw new Error('This repeat rule has an impossible interval')
    return init.call(this)
  }
}

// Time zones by their whole definition, never by the name a calendar gives them
const knownZones = new Map<string, ICALNamespace.Timezone>()
const MAX_KNOWN_ZONES = 100
const MAX_KNOWN_ZONE_CHARS = 20_000

// The library searches the rest of the line for every parameter, and every zone for each date in a zone the
// calendar does not define.
function limitLookups(ical: IcalModule): void {
  const parse = ical.parse as unknown as Record<string, (...args: unknown[]) => unknown>
  const { _handleContentLine: handleLine, _rfc6868Escape: readParameter } = parse
  let parametersLeft = Infinity
  parse._handleContentLine = (...args) => {
    parametersLeft = MAX_PARAMETERS_PER_LINE
    return handleLine(...args)
  }
  parse._rfc6868Escape = (...args) => {
    parametersLeft -= 1
    if (parametersLeft < 0) throw new Error('A line of this calendar has too many parameters')
    return readParameter(...args)
  }

  interface Root {
    parent: unknown
    jCal: [string, unknown[], unknown[]]
    _timezoneCache?: Map<string, unknown>
    getAllSubcomponents(name: string): ICALNamespace.Component[]
  }
  const component = ical.Component.prototype as unknown as { getTimeZoneByID: (this: Root, tzid: string) => unknown }
  const original = component.getTimeZoneByID
  const zonesOf = new WeakMap<Root, { size: number; byId: Map<string, ICALNamespace.Component> }>()
  component.getTimeZoneByID = function (this: Root, tzid: string) {
    if (this.parent || !this._timezoneCache || this._timezoneCache.has(tzid)) return original.call(this, tzid)
    let zones = zonesOf.get(this)
    if (!zones || zones.size !== this.jCal[2].length) {
      zones = { size: this.jCal[2].length, byId: new Map() }
      for (const zone of this.getAllSubcomponents('vtimezone')) {
        const id = String(zone.getFirstPropertyValue('tzid') ?? '')
        if (id && !zones.byId.has(id)) zones.byId.set(id, zone)
      }
      zonesOf.set(this, zones)
    }
    const found = zones.byId.get(tzid)
    if (!found) return null
    // Working out a zone takes milliseconds, and a calendar server sends the same one with every event
    const key = JSON.stringify(found.jCal)
    let zone = knownZones.get(key)
    if (!zone) {
      const small = key.length <= MAX_KNOWN_ZONE_CHARS
      zone = new ical.Timezone({ component: small ? new ical.Component(JSON.parse(key)) : found, tzid })
      if (knownZones.size >= MAX_KNOWN_ZONES) knownZones.clear()
      if (small) knownZones.set(key, zone)
    }
    this._timezoneCache.set(tzid, zone)
    return zone
  }
}

// Time a whole calendar may spend, shared by its events
export interface RecurAllowance {
  msLeft: number
}

/** Runs ical.js date work on untrusted calendar data; throws when it takes too long. Not nestable. */
export function withinRecurLimits<T>(work: () => T, allowance: RecurAllowance = { msLeft: MAX_RECUR_MS }): T {
  const startedAt = Date.now()
  stepsLeft = MAX_RECUR_STEPS
  deadline = startedAt + Math.min(MAX_RECUR_MS, allowance.msLeft)
  try {
    return work()
  } finally {
    allowance.msLeft -= Date.now() - startedAt
    stepsLeft = Infinity
    deadline = Infinity
  }
}

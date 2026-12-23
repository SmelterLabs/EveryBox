import { cleanTrailingPunctuation, formatLocalDateInput, formatLocalTimeInput } from './eventUtils'

export interface ExtractedSelectionDraft {
  dateStr: string
  startTime: string
  endTime: string
  location?: string
  matchedDate: boolean
  matchedTime: boolean
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11
}

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6
}

const MEETING_URL_RE =
  /https?:\/\/(?:[a-z0-9-]+\.)?(?:zoom\.us\/[jw]\/[^\s"'<>)]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s"'<>)]+|teams\.live\.com\/meet\/[^\s"'<>)]+|meet\.google\.com\/[a-z0-9-]+[^\s"'<>)]*|webex\.com\/[^\s"'<>)]+|meet\.goto\.com\/[^\s"'<>)]+|gotomeet\.me\/[^\s"'<>)]+|whereby\.com\/[^\s"'<>)]+)/i

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function to24Hour(hour: number, meridiem?: string): number | null {
  if (meridiem) {
    if (hour < 1 || hour > 12) return null
    const lower = meridiem.toLowerCase()
    if (lower.startsWith('p')) return hour === 12 ? 12 : hour + 12
    return hour === 12 ? 0 : hour
  }
  if (hour < 0 || hour > 23) return null
  return hour
}

function makeValidDate(year: number, monthIndex: number, day: number): Date | null {
  const dt = new Date(year, monthIndex, day, 0, 0, 0, 0)
  if (dt.getFullYear() !== year || dt.getMonth() !== monthIndex || dt.getDate() !== day) {
    return null
  }
  return dt
}

function extractDateFromText(text: string, ref: Date): Date | null {
  const refStart = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate())

  // 1. ISO date: YYYY-MM-DD
  const isoMatch = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(text)
  if (isoMatch) {
    const dt = makeValidDate(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]))
    if (dt) return dt
  }

  // 2. Named month + day: "May 14", "May 14th, 2026", "Sep 3 2026"
  const monthDayRe =
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/i
  const monthDayMatch = monthDayRe.exec(text)
  if (monthDayMatch) {
    const month = MONTH_INDEX[monthDayMatch[1].toLowerCase()]
    const day = Number(monthDayMatch[2])
    const explicitYear = monthDayMatch[3] ? Number(monthDayMatch[3]) : null
    if (month !== undefined) {
      let year = explicitYear ?? refStart.getFullYear()
      let dt = makeValidDate(year, month, day)
      if (dt && !explicitYear && dt.getTime() < refStart.getTime() - 24 * 3600_000) {
        dt = makeValidDate(year + 1, month, day)
      }
      if (dt) return dt
    }
  }

  // 3. Day + named month: "14 May 2026", "14th of May"
  const dayMonthRe =
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:,?\s+(\d{4}))?\b/i
  const dayMonthMatch = dayMonthRe.exec(text)
  if (dayMonthMatch) {
    const day = Number(dayMonthMatch[1])
    const month = MONTH_INDEX[dayMonthMatch[2].toLowerCase()]
    const explicitYear = dayMonthMatch[3] ? Number(dayMonthMatch[3]) : null
    if (month !== undefined) {
      let year = explicitYear ?? refStart.getFullYear()
      let dt = makeValidDate(year, month, day)
      if (dt && !explicitYear && dt.getTime() < refStart.getTime() - 24 * 3600_000) {
        dt = makeValidDate(year + 1, month, day)
      }
      if (dt) return dt
    }
  }

  // 4. Slash date: M/D/YYYY or M/D
  const slashMatch = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(text)
  if (slashMatch) {
    const month = Number(slashMatch[1]) - 1
    const day = Number(slashMatch[2])
    let year = refStart.getFullYear()
    const explicitYear = slashMatch[3]
    if (explicitYear) {
      const yNum = Number(explicitYear)
      year = explicitYear.length === 2 ? 2000 + yNum : yNum
    }
    let dt = makeValidDate(year, month, day)
    if (dt && !explicitYear && dt.getTime() < refStart.getTime() - 24 * 3600_000) {
      dt = makeValidDate(year + 1, month, day)
    }
    if (dt) return dt
  }

  // 5. Relative keywords: today / tomorrow
  if (/\btomorrow\b/i.test(text)) {
    const dt = new Date(refStart)
    dt.setDate(dt.getDate() + 1)
    return dt
  }
  if (/\btoday\b/i.test(text)) {
    return refStart
  }

  // 6. Weekday name: "(next|this)? Thursday"
  const weekdayRe =
    /\b(?:(next|this)\s+)?(sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat)\b/i
  const weekdayMatch = weekdayRe.exec(text)
  if (weekdayMatch) {
    const qualifier = weekdayMatch[1]?.toLowerCase()
    const targetDow = WEEKDAY_INDEX[weekdayMatch[2].toLowerCase()]
    if (targetDow !== undefined) {
      const refDow = refStart.getDay()
      let delta = (targetDow - refDow + 7) % 7
      if (qualifier === 'next') {
        delta = delta === 0 ? 7 : delta + (targetDow <= refDow ? 0 : 7)
      } else if (delta === 0) {
        delta = 0
      }
      const dt = new Date(refStart)
      dt.setDate(dt.getDate() + delta)
      return dt
    }
  }

  return null
}

function formatHm(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, totalMinutes))
  const h = Math.floor(clamped / 60)
  const m = clamped % 60
  return `${pad2(h)}:${pad2(m)}`
}

function extractTimeRangeFromText(text: string): { startTime: string; endTime: string } | null {
  // 1. Time range with 12-hour meridiem on end (and optionally start): "2-3pm", "2:30 PM - 3:45 PM", "10am to 11:30am"
  const range12Re =
    /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(?:(a\.?m\.?|p\.?m\.?)\s*)?(?:-|–|—|to)\s*(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i
  const r12 = range12Re.exec(text)
  if (r12) {
    const startH = Number(r12[1])
    const startM = r12[2] ? Number(r12[2]) : 0
    const endH = Number(r12[4])
    const endM = r12[5] ? Number(r12[5]) : 0
    const endMer = r12[6]
    let startMer = r12[3] || endMer
    // Handle "11 - 1pm" -> 11am to 1pm
    if (!r12[3] && endMer.toLowerCase().startsWith('p') && startH > endH && startH !== 12) {
      startMer = 'am'
    }
    const s24 = to24Hour(startH, startMer)
    const e24 = to24Hour(endH, endMer)
    if (s24 !== null && e24 !== null) {
      const startMins = s24 * 60 + startM
      const endMins = e24 * 60 + endM
      if (endMins > startMins) {
        return { startTime: formatHm(startMins), endTime: formatHm(endMins) }
      }
    }
  }

  // 2. 24-hour time range: "14:00 - 15:30" or "09:00 to 10:15"
  const range24Re = /\b([01]?\d|2[0-3]):([0-5]\d)\s*(?:-|–|—|to)\s*([01]?\d|2[0-3]):([0-5]\d)\b/i
  const r24 = range24Re.exec(text)
  if (r24) {
    const startMins = Number(r24[1]) * 60 + Number(r24[2])
    const endMins = Number(r24[3]) * 60 + Number(r24[4])
    if (endMins > startMins) {
      return { startTime: formatHm(startMins), endTime: formatHm(endMins) }
    }
  }

  // 3. Single 12-hour time: "2pm", "2:30 PM", "10:15 a.m."
  const single12Re = /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i
  const s12 = single12Re.exec(text)
  if (s12) {
    const h24 = to24Hour(Number(s12[1]), s12[3])
    const m = s12[2] ? Number(s12[2]) : 0
    if (h24 !== null) {
      const startMins = h24 * 60 + m
      const endMins = Math.min(23 * 60 + 45, startMins + 60)
      return { startTime: formatHm(startMins), endTime: formatHm(endMins) }
    }
  }

  // 4. Single 24-hour time: "14:30"
  const single24Re = /\b([01]?\d|2[0-3]):([0-5]\d)\b/
  const s24 = single24Re.exec(text)
  if (s24) {
    const startMins = Number(s24[1]) * 60 + Number(s24[2])
    const endMins = Math.min(23 * 60 + 45, startMins + 60)
    return { startTime: formatHm(startMins), endTime: formatHm(endMins) }
  }

  // 5. Named times: noon / midnight
  if (/\bnoon\b/i.test(text)) {
    return { startTime: '12:00', endTime: '13:00' }
  }
  if (/\bmidnight\b/i.test(text)) {
    return { startTime: '00:00', endTime: '01:00' }
  }

  return null
}

/**
 * Extracts a date, start/end time, and optional meeting URL from user-selected email text.
 * Uses `referenceDateMs` (e.g. the email's timestamp) to resolve relative/explicit dates in the text,
 * and falls back to `fallbackNowMs` (today + next rounded hour) when the selection omits a date or time.
 */
export function extractEventDraftFromSelection(
  selectedText: string,
  referenceDateMs: number = Date.now(),
  fallbackNowMs: number = Date.now()
): ExtractedSelectionDraft {
  const ref = new Date(Number.isFinite(referenceDateMs) ? referenceDateMs : Date.now())
  const now = new Date(Number.isFinite(fallbackNowMs) ? fallbackNowMs : Date.now())
  // The text comes from an email, so its length and its runs of white space are the sender's choice
  const text = selectedText.replace(/\s+/g, ' ').slice(0, 10_000)
  const extractedDate = extractDateFromText(text, ref)
  const extractedTime = extractTimeRangeFromText(text)

  const targetDate = extractedDate || new Date(now.getFullYear(), now.getMonth(), now.getDate())

  let startTime: string
  let endTime: string
  if (extractedTime) {
    startTime = extractedTime.startTime
    endTime = extractedTime.endTime
  } else {
    const nextHour = new Date(now)
    nextHour.setMinutes(0, 0, 0)
    nextHour.setHours(nextHour.getHours() + 1)
    if (nextHour.getHours() >= 23) {
      startTime = '09:00'
      endTime = '10:00'
    } else {
      const endHour = new Date(nextHour.getTime() + 60 * 60_000)
      startTime = formatLocalTimeInput(nextHour)
      endTime = formatLocalTimeInput(endHour)
    }
  }

  const urlMatch = MEETING_URL_RE.exec(text)
  const location = urlMatch ? cleanTrailingPunctuation(urlMatch[0]) : undefined

  return {
    dateStr: formatLocalDateInput(targetDate),
    startTime,
    endTime,
    location,
    matchedDate: Boolean(extractedDate),
    matchedTime: Boolean(extractedTime)
  }
}
